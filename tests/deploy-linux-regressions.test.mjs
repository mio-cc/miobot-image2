import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const deployScript = await fs.readFile(path.join(projectRoot, 'deploy-linux.sh'), 'utf8');

function section(startMarker, endMarker) {
  const start = deployScript.indexOf(startMarker);
  const end = deployScript.indexOf(endMarker, start + startMarker.length);
  assert.notEqual(start, -1, 'missing section: ' + startMarker);
  assert.notEqual(end, -1, 'missing section end: ' + endMarker);
  return deployScript.slice(start, end);
}

test('Linux deployment defaults to a dedicated account and aligns ownership', () => {
  assert.match(deployScript, /SERVICE_USER="\$\{SERVICE_USER-\$\{APP_NAME\}\}"/);
  assert.match(deployScript, /SERVICE_GROUP="\$\{SERVICE_GROUP-\$\{SERVICE_USER\}\}"/);
  assert.match(deployScript, /validate_account_name SERVICE_USER/);
  assert.match(deployScript, /validate_account_name SERVICE_GROUP/);
  assert.match(deployScript, /\[ "\$value" != root \]/);
  assert.match(deployScript, /groupadd --system "\$SERVICE_GROUP"/);
  assert.match(deployScript, /useradd --system --gid "\$SERVICE_GROUP"/);

  const ownership = section('service_ownership() {', 'prepare_service_account_migration() {');
  for (const variable of ['$APP_DIR', '$DATA_DIR', '$RUNTIME_DIR', '$CANVAS_ASSET_DIR', '$LOG_DIR']) {
    assert.ok(ownership.includes(variable), 'ownership must cover ' + variable);
  }
  assert.match(ownership, /chown -R --no-dereference "\$\{SERVICE_USER\}:\$\{SERVICE_GROUP\}"/);
  assert.match(ownership, /chown "\$\{SERVICE_USER\}:\$\{SERVICE_GROUP\}" "\$path"/);
  assert.match(ownership, /chmod 0600 "\$ENV_FILE"/);
});

test('systemd unit uses configured non-root account and the protected environment file', () => {
  const unit = section('write_systemd_unit() {', 'service_exists() {');
  assert.match(unit, /User=\$\{SERVICE_USER\}/);
  assert.match(unit, /Group=\$\{SERVICE_GROUP\}/);
  assert.match(unit, /EnvironmentFile=-\$\{ENV_FILE\}/);
  assert.doesNotMatch(unit, /User=root/);
  assert.doesNotMatch(unit, /Group=root/);
  assert.match(unit, /\[ ! -L "\$unit_path" \]/);
  assert.match(unit, /chmod 0644 "\$unit_path"/);
});

test('existing root services have an explicit stop and account migration path', () => {
  const detection = section('detect_runtime_layout() {', 'require_root() {');
  assert.ok(detection.includes("sed -n 's/^[[:space:]]*User=//p'"));
  assert.ok(detection.includes("sed -n 's/^[[:space:]]*Group=//p'"));
  assert.match(detection, /SERVICE_MIGRATION_NEEDED=1/);
  assert.match(detection, /Explicit SERVICE_USER\/GROUP values/);

  const migration = section('prepare_service_account_migration() {', 'detect_pm() {');
  assert.match(migration, /systemctl stop "\$SERVICE_NAME"/);
  assert.match(migration, /SERVICE_MIGRATION_NEEDED=0/);
});

test('health failures remain non-zero and sensitive source files remain excluded', () => {
  const health = section('health_check() {', 'doctor() {');
  assert.match(health, /return 1/);
  assert.doesNotMatch(deployScript, /health_check\s*\|\|\s*true/);

  const sync = section('sync_source() {', 'find_git_repo_dir() {');
  for (const pattern of [
    "--exclude 'ss/'",
    "--exclude '**/ss/'",
    "--exclude '*.pem'",
    "--exclude '*.key'",
    "--exclude '*.p12'",
    "--exclude '*.pfx'",
    "--exclude 'id_rsa'",
    "--exclude 'id_ed25519'",
    "--exclude 'id_ecdsa'",
    "--exclude '*-deploy-key'",
    "--exclude '*-deploy-key.pub'",
  ]) {
    assert.ok(sync.includes(pattern), 'missing sensitive source exclusion: ' + pattern);
  }
});
