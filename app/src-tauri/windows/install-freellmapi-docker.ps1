$ErrorActionPreference = 'Stop'

$dir = Join-Path $env:APPDATA 'com.jezoock.voice2notes\freellmapi'
New-Item -ItemType Directory -Force -Path $dir | Out-Null

$envFile = Join-Path $dir '.env'
if (-not (Test-Path $envFile)) {
  $bytes = New-Object Byte[] 32
  [Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($bytes)
  $key = -join ($bytes | ForEach-Object { '{0:x2}' -f $_ })
  @(
    '# Genere par l''installateur voice2Notes - ne supprimez pas ENCRYPTION_KEY.'
    "ENCRYPTION_KEY=$key"
    'PORT=3001'
    'HOST_BIND=127.0.0.1'
  ) | Set-Content -Path $envFile -Encoding UTF8
}

$composeLines = @(
  'services:'
  '  freellmapi:'
  '    image: ghcr.io/tashfeenahmed/freellmapi:latest'
  '    container_name: voice2notes-freellmapi'
  '    env_file:'
  '      - .env'
  '    environment:'
  '      NODE_ENV: production'
  '      PORT: "3001"'
  '    ports:'
  '      - "${HOST_BIND:-127.0.0.1}:${PORT:-3001}:3001"'
  '    volumes:'
  '      - freellmapi-data:/app/server/data'
  '    extra_hosts:'
  '      - "host.docker.internal:host-gateway"'
  '    restart: unless-stopped'
  ''
  'volumes:'
  '  freellmapi-data:'
)
$composeLines | Set-Content -Path (Join-Path $dir 'docker-compose.yml') -Encoding UTF8

Set-Location $dir
docker compose pull
docker compose up -d --remove-orphans
