require('dotenv').config();

const axios = require('axios');
const fs = require('fs');
const he = require('he');
const path = require('path');
const winston = require('winston');

const logDir = path.join(__dirname, 'logs');
if (!fs.existsSync(logDir)) {
  fs.mkdirSync(logDir);
}

const logger = winston.createLogger({
  level: process.env.LOG_LEVEL || 'info',
  format: winston.format.combine(
    winston.format.timestamp(),
    winston.format.errors({ stack: true }),
    winston.format.json()
  ),
  transports: [
    new winston.transports.File({
      filename: path.join(logDir, 'dispatch-error.log'),
      level: 'error'
    }),
    new winston.transports.File({
      filename: path.join(logDir, 'dispatch-combined.log')
    }),
    new winston.transports.Console({
      format: winston.format.combine(
        winston.format.colorize(),
        winston.format.printf((info) => `${info.timestamp} ${info.level}: ${info.message}`)
      )
    })
  ]
});

const DISPATCH_STATUS = {
  PENDING: 0,
  DISPATCHING: 1,
  COMPLETED: 2,
  FAILED: 3,
  INCOMPLETE: 4
};

function envInt(name, fallback) {
  const value = Number.parseInt(process.env[name], 10);
  return Number.isFinite(value) && value >= 0 ? value : fallback;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function compact(value, maxLength = 4000) {
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  if (!text) return '';
  return text.length > maxLength ? `${text.slice(0, maxLength)}...` : text;
}

function formatMessage(raw, fullname, username) {
  let message = String(raw || '')
    .replace(/<fullname>/gi, fullname || '')
    .replace(/<kc_username>/gi, username || '');

  if (/[&](?:#[0-9]+|#x[0-9a-fA-F]+|[a-zA-Z0-9]+);/.test(message)) {
    message = he.decode(message);
  }

  if (/<(?:pledge_amount|amount)>/i.test(message)) {
    throw permanentError('Unresolved pledge amount tag in queued message.');
  }

  return message;
}

function isProviderSuccess(response) {
  const body = response.data;
  if (response.status < 200 || response.status >= 300) return false;
  return body?.status === 'ok' && typeof body?.message?.id === 'string' && body.message.id.length > 0;
}

function providerErrorMessage(error) {
  if (!error.response) {
    return error.message;
  }

  return `Provider HTTP ${error.response.status}: ${compact(error.response.data || error.message)}`;
}

function isNonRetryableProviderError(error) {
  if (error.nonRetryable) return true;
  const status = error.response?.status;
  return status >= 400 && status < 500 && status !== 408 && status !== 429;
}

function permanentError(message) {
  const error = new Error(message);
  error.nonRetryable = true;
  return error;
}

function isRetryableJob(job) {
  if (job.status !== 'failed') return true;
  const error = String(job.error || '');
  if (error.startsWith('[permanent] ')) return false;
  const match = error.match(/Provider HTTP (\d{3})\b/);
  return !match || !isNonRetryableProviderError({ response: { status: Number(match[1]) } });
}

function buildKingsChatPayload(job, message) {
  if (!job.kc_id) throw permanentError('Missing kc_id (KingsChat profile.id) for queued job.');
  if (!message.trim()) throw permanentError('Message must contain visible text.');
  const senderId = String(job.sender_kc_id || '').trim();
  if (!/^[a-f0-9]{24}$/i.test(senderId)) {
    const error = new Error('Missing sender_kc_id: the campaign owner must have a linked KingsChat profile. No message was sent.');
    error.nonRetryable = true;
    throw error;
  }

  const payload = {
    sender_id: senderId,
    recipient_id: String(job.kc_id),
    message: { body: { text: { body: message } } }
  };

  return payload;
}

class DispatchWorker {
  constructor() {
    this.apiBaseUrl = process.env.API_BASE_URL || 'https://kingslist.pro/app/default/api';
    this.kingsChatEndpoint = process.env.KINGSCHAT_API_ENDPOINT || 'https://connect.kingsch.at/developer/api/messages';
    this.kingsChatApiKey = (process.env.KINGSCHAT_API_KEY || '').trim();
    this.pollIntervalMs = envInt('POLL_INTERVAL_MS', 60000);
    this.rateLimitDelayMs = envInt('RATE_LIMIT_DELAY_MS', 900);
    this.maxAttempts = envInt('MAX_ATTEMPTS', 3);
    this.maxJobsPerRun = envInt('MAX_JOBS_PER_RUN', 0);
    this.requestTimeoutMs = envInt('REQUEST_TIMEOUT_MS', 45000);
    this.dryRun = String(process.env.DRY_RUN || 'false').toLowerCase() === 'true';
    this.processFailedJobs = String(process.env.PROCESS_FAILED_JOBS || 'true').toLowerCase() === 'true';
    this.runOnce = String(process.env.RUN_ONCE || 'false').toLowerCase() === 'true';
    this.targetDmsgId = process.env.TARGET_DMSG_ID || '';
    this.isProcessing = false;
    this.http = axios.create({ timeout: this.requestTimeoutMs });
  }

  validateConfig() {
    if (this.dryRun) {
      return;
    }

    if (!this.kingsChatApiKey) {
      throw new Error('KINGSCHAT_API_KEY is required unless DRY_RUN=true.');
    }
  }

  async getPendingJobs() {
    const response = await this.http.get(`${this.apiBaseUrl}/getDispatchQueue.php`);
    const jobs = (response.data?.data || []).filter(isRetryableJob);

    const filteredJobs = this.processFailedJobs
      ? jobs
      : jobs.filter((job) => job.status === 'pending');

    const targetedJobs = this.targetDmsgId
      ? filteredJobs.filter((job) => String(job.dmsg_id) === String(this.targetDmsgId))
      : filteredJobs;

    return this.maxJobsPerRun > 0 ? targetedJobs.slice(0, this.maxJobsPerRun) : targetedJobs;
  }

  async updateJobStatus(jobId, status, error = null) {
    try {
      await this.http.post(`${this.apiBaseUrl}/setDispatchStatus.php`, {
        id: jobId,
        status,
        error: error ? compact(`${isNonRetryableProviderError(error) ? '[permanent] ' : ''}${error.message || error}`) : null
      });
      logger.info(`Updated queue job ${jobId} to ${status}`);
    } catch (err) {
      logger.error(`Failed to update queue job ${jobId}: ${err.message}`);
    }
  }

  async updateDispatchCount(dmsgId, additionalCount, status) {
    try {
      await this.http.post(`${this.apiBaseUrl}/updateDispatchCount.php`, {
        dmsg_id: dmsgId,
        dispatch_count: additionalCount,
        status
      }, {
        headers: { 'Content-Type': 'application/json' }
      });
      logger.info(`Updated dispatch ${dmsgId}: +${additionalCount}, status ${status}`);
    } catch (err) {
      logger.error(`Failed to update dispatch ${dmsgId}: ${err.message}`);
    }
  }

  async saveLog(job, status, error = null) {
    const payload = {
      dmsg_id: job.dmsg_id,
      list_id: job.list_id,
      user_id: job.user_id,
      kc_id: job.kc_id,
      kc_username: job.username,
      fullname: job.fullname,
      status,
      error: error ? compact(error) : null
    };

    try {
      await this.http.post(`${this.apiBaseUrl}/save_log.php`, payload, {
        headers: { 'Content-Type': 'application/json' }
      });
      logger.info(`Saved ${status} log for ${job.kc_id}`);
    } catch (err) {
      logger.error(`Failed to save ${status} log for ${job.kc_id}: ${err.message}`);
    }
  }

  async submitToKingsChat(payload) {
    const response = await this.http.post(this.kingsChatEndpoint, payload, {
      headers: {
        'Content-Type': 'application/json',
        'Accept': 'application/json',
        'api-key': this.kingsChatApiKey
      }
    });

    if (!isProviderSuccess(response)) {
      const error = new Error(`KingsChat returned an unexpected success response: ${compact(response.data)}`);
      error.response = response;
      throw error;
    }

    return response;
  }

  async submitNotification(job, message) {
    const payload = buildKingsChatPayload(job, message);

    if (this.dryRun) {
      logger.info(`DRY_RUN accepted job ${job.id} for ${job.kc_id}`);
      return {
        status: 200,
        data: { dryRun: true, status: 'ok', message: { id: `dry-run-${job.id}` } }
      };
    }

    return this.submitToKingsChat(payload);
  }

  async sendWithRetry(job) {
    const message = formatMessage(job.message, job.fullname, job.username);
    let lastError = null;

    for (let attempt = 1; attempt <= this.maxAttempts; attempt++) {
      try {
        const response = await this.submitNotification(job, message);
        logger.info(`KingsChat accepted ${job.kc_id} on attempt ${attempt}: HTTP ${response.status}, message ${response.data.message.id}`);
        return response;
      } catch (err) {
        lastError = err;
        logger.warn(`Attempt ${attempt}/${this.maxAttempts} failed for ${job.kc_id}: ${providerErrorMessage(err)}`);

        if (isNonRetryableProviderError(err)) {
          break;
        }

        if (attempt < this.maxAttempts) {
          await sleep(1000 * attempt);
        }
      }
    }

    if (lastError) {
      lastError.message = providerErrorMessage(lastError);
      throw lastError;
    }

    throw new Error(`Failed after ${this.maxAttempts} attempts.`);
  }

  groupByDispatch(jobs) {
    return jobs.reduce((groups, job) => {
      const key = String(job.dmsg_id);
      groups[key] = groups[key] || [];
      groups[key].push(job);
      return groups;
    }, {});
  }

  async processDispatch(dmsgId, jobs) {
    logger.info(`Processing dispatch ${dmsgId} with ${jobs.length} queued recipient(s)`);
    await this.updateDispatchCount(dmsgId, 0, DISPATCH_STATUS.DISPATCHING);

    let successCount = 0;
    let failCount = 0;

    for (const job of jobs) {
      try {
        await this.updateJobStatus(job.id, 'processing');
        await this.sendWithRetry(job);
        await this.saveLog(job, 'success');
        await this.updateJobStatus(job.id, 'completed');
        successCount++;
      } catch (err) {
        failCount++;
        await this.saveLog(job, 'failed', err.message);
        await this.updateJobStatus(job.id, 'failed', err);
        logger.error(`Failed job ${job.id} (${job.kc_id}): ${err.message}`);
      }

      if (this.rateLimitDelayMs > 0) {
        await sleep(this.rateLimitDelayMs);
      }
    }

    let finalStatus = DISPATCH_STATUS.COMPLETED;
    if (successCount === 0 && failCount > 0) {
      finalStatus = DISPATCH_STATUS.FAILED;
    } else if (failCount > 0) {
      finalStatus = DISPATCH_STATUS.INCOMPLETE;
    }

    await this.updateDispatchCount(dmsgId, successCount, finalStatus);
    logger.info(`Dispatch ${dmsgId} complete: ${successCount} submitted, ${failCount} failed`);
  }

  async processJobs() {
    if (this.isProcessing) {
      logger.info('Previous processing cycle is still running; skipping this tick.');
      return;
    }

    this.isProcessing = true;

    try {
      const jobs = await this.getPendingJobs();

      if (!jobs.length) {
        logger.info('No pending dispatch jobs found.');
        return;
      }

      logger.info(`Found ${jobs.length} pending/retryable dispatch job(s).`);
      const groupedJobs = this.groupByDispatch(jobs);

      for (const [dmsgId, dispatchJobs] of Object.entries(groupedJobs)) {
        await this.processDispatch(dmsgId, dispatchJobs);
      }
    } catch (err) {
      logger.error(`Worker processing error: ${err.message}`);
    } finally {
      this.isProcessing = false;
    }
  }

  start() {
    this.validateConfig();
    logger.info('Starting Kingslist Dispatch API v3 worker');
    logger.info(`API base: ${this.apiBaseUrl}`);
    logger.info(`KingsChat endpoint: ${this.kingsChatEndpoint}`);
    logger.info('Sender mode: campaign owner KingsChat profile (sender_kc_id)');
    logger.info(`Dry run: ${this.dryRun}`);
    logger.info(`Process failed jobs: ${this.processFailedJobs}`);
    logger.info('Retry policy: permanent failures excluded; temporary failures remain retryable');
    logger.info(`Run once: ${this.runOnce}`);
    logger.info(`Target dispatch: ${this.targetDmsgId || 'all'}`);
    logger.info(`Max jobs per run: ${this.maxJobsPerRun || 'unlimited'}`);

    if (this.runOnce) {
      this.processJobs()
        .then(() => process.exit(0))
        .catch((err) => {
          logger.error(`Run once failed: ${err.message}`);
          process.exit(1);
        });
      return;
    }

    this.processJobs();
    setInterval(() => this.processJobs(), this.pollIntervalMs);
  }
}

if (require.main === module) {
  const worker = new DispatchWorker();
  worker.start();

  process.on('SIGINT', () => {
    logger.info('Gracefully shutting down...');
    process.exit(0);
  });

  process.on('SIGTERM', () => {
    logger.info('Gracefully shutting down...');
    process.exit(0);
  });
}

module.exports = {
  DispatchWorker,
  buildKingsChatPayload,
  formatMessage,
  isNonRetryableProviderError,
  isRetryableJob,
  isProviderSuccess
};

