<?php
declare(strict_types=1);

header('Content-Type: application/json');

if ($_SERVER['REQUEST_METHOD'] !== 'POST') {
    http_response_code(405);
    echo json_encode(['success' => false, 'error' => 'Method not allowed']);
    exit;
}

$config = [
    'worker_token' => getenv('KINGSLIST_WORKER_TOKEN') ?: '',
    'espees_endpoint' => getenv('ESPEES_ENDPOINT') ?: 'https://web.espees.org/api/notifications/send/kingslist',
    'espees_api_token' => getenv('ESPEES_API_TOKEN') ?: '',
];

$configFile = __DIR__ . '/dispatch-bridge.config.php';
if (is_file($configFile)) {
    $fileConfig = require $configFile;
    if (is_array($fileConfig)) {
        $config = array_merge($config, $fileConfig);
    }
}

$requestToken = $_SERVER['HTTP_X_KINGSLIST_WORKER_TOKEN'] ?? '';
if (empty($config['worker_token']) || !hash_equals((string) $config['worker_token'], (string) $requestToken)) {
    http_response_code(401);
    echo json_encode(['success' => false, 'error' => 'Unauthorized worker']);
    exit;
}

if (empty($config['espees_api_token'])) {
    http_response_code(500);
    echo json_encode(['success' => false, 'error' => 'Bridge is missing Espees API token']);
    exit;
}

$input = json_decode((string) file_get_contents('php://input'), true);
if (!is_array($input)) {
    http_response_code(400);
    echo json_encode(['success' => false, 'error' => 'Invalid JSON body']);
    exit;
}

$required = ['refreshToken', 'message', 'kcID'];
foreach ($required as $field) {
    if (!isset($input[$field]) || trim((string) $input[$field]) === '') {
        http_response_code(400);
        echo json_encode(['success' => false, 'error' => "Missing required field: {$field}"]);
        exit;
    }
}

$payload = [
    'refreshToken' => trim((string) $input['refreshToken']),
    'message' => (string) $input['message'],
    'kcID' => trim((string) $input['kcID']),
];

$ch = curl_init((string) $config['espees_endpoint']);
curl_setopt_array($ch, [
    CURLOPT_POST => true,
    CURLOPT_POSTFIELDS => json_encode($payload),
    CURLOPT_RETURNTRANSFER => true,
    CURLOPT_TIMEOUT => 45,
    CURLOPT_HTTPHEADER => [
        'Content-Type: application/json',
        'API-TOKEN: ' . $config['espees_api_token'],
    ],
]);

$responseBody = curl_exec($ch);
$curlError = curl_error($ch);
$httpCode = (int) curl_getinfo($ch, CURLINFO_HTTP_CODE);
curl_close($ch);

if ($curlError) {
    http_response_code(502);
    echo json_encode([
        'success' => false,
        'error' => 'Bridge cURL error',
        'detail' => $curlError,
    ]);
    exit;
}

$decodedResponse = json_decode((string) $responseBody, true);
$accepted = $httpCode >= 200 && $httpCode < 300;

http_response_code($httpCode ?: 502);
echo json_encode([
    'success' => $accepted,
    'provider_http_code' => $httpCode,
    'provider_response' => $decodedResponse ?? $responseBody,
]);
