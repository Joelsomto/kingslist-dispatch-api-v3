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
    throw new Error('Unresolved pledge amount tag in queued message.');
  }

  return message;
}

function isProviderSuccess(response) {
  const body = response.data;
  if (response.status < 200 || response.status >= 300) return false;
  if (body && typeof body === 'object') {
    if (body.success === false) return false;
    if (String(body.status || '').toLowerCase() === 'error') return false;
  }
  return true;
}

function providerErrorMessage(error) {
  if (!error.response) {
    return error.message;
  }

  return `Provider HTTP ${error.response.status}: ${compact(error.response.data || error.message)}`;
}

function isNonRetryableProviderError(error) {
  const status = error.response?.status;
  return status === 400 || status === 401 || status === 403;
}

class DispatchWorker {
  constructor() {
    this.apiBaseUrl = process.env.API_BASE_URL || 'https://kingslist.pro/app/default/api';
    this.dispatchBridgeUrl = process.env.DISPATCH_BRIDGE_URL || '';
    this.dispatchBridgeToken = (process.env.DISPATCH_BRIDGE_TOKEN || '').trim();
    this.espeesEndpoint = process.env.ESPEES_ENDPOINT || 'https://web.espees.org/api/notifications/send/kingslist';
    this.espeesApiToken = (process.env.ESPEES_API_TOKEN || '').trim();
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

    if (this.dispatchBridgeUrl && !this.dispatchBridgeToken) {
      throw new Error('DISPATCH_BRIDGE_TOKEN is required when DISPATCH_BRIDGE_URL is set.');
    }

    if (!this.dispatchBridgeUrl && !this.espeesApiToken) {
      throw new Error('ESPEES_API_TOKEN is required unless DISPATCH_BRIDGE_URL is set or DRY_RUN=true.');
    }
  }

  async getPendingJobs() {
    const response = await this.http.get(`${this.apiBaseUrl}/getDispatchQueue.php`);
    const jobs = response.data?.data || [];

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
        error: error ? compact(error.message || error) : null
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

  async submitDirectToEspees(payload) {
    const response = await this.http.post(this.espeesEndpoint, payload, {
      headers: {
        'Content-Type': 'application/json',
        'API-TOKEN': this.espeesApiToken
      }
    });

    if (!isProviderSuccess(response)) {
      throw new Error(`Provider rejected request: ${compact(response.data)}`);
    }

    return response;
  }

  async submitViaBridge(payload) {
    const response = await this.http.post(this.dispatchBridgeUrl, payload, {
      headers: {
        'Content-Type': 'application/json',
        'X-KINGSLIST-WORKER-TOKEN': this.dispatchBridgeToken
      }
    });

    if (!isProviderSuccess(response)) {
      throw new Error(`Bridge rejected request: ${compact(response.data)}`);
    }

    return response;
  }

  async submitNotification(job, message) {
    if (!job.refresh_token) {
      throw new Error('Missing refresh_token for queued job.');
    }

    const payload = {
      refreshToken: job.refresh_token,
      message,
      kcID: job.kc_id
    };

    if (this.dryRun) {
      logger.info(`DRY_RUN accepted job ${job.id} for ${job.kc_id}`);
      return {
        status: 200,
        data: { dryRun: true, accepted: true }
      };
    }

    if (this.dispatchBridgeUrl) {
      return this.submitViaBridge(payload);
    }

    return this.submitDirectToEspees(payload);
  }

  async sendWithRetry(job) {
    const message = formatMessage(job.message, job.fullname, job.username);
    let lastError = null;

    for (let attempt = 1; attempt <= this.maxAttempts; attempt++) {
      try {
        const response = await this.submitNotification(job, message);
        logger.info(`Notification accepted ${job.kc_id} on attempt ${attempt}: HTTP ${response.status}`);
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
    logger.info(`Dispatch bridge: ${this.dispatchBridgeUrl || 'disabled'}`);
    logger.info(`Espees endpoint: ${this.espeesEndpoint}`);
    logger.info(`Dry run: ${this.dryRun}`);
    logger.info(`Process failed jobs: ${this.processFailedJobs}`);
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
