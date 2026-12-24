'use strict';
// Starts Podman and the chosen apps when you sign in to Windows. Only runs when the server was
// launched by the startup shortcut (Start-Portal.ps1 -SignIn), so restarting Wharfkey by hand never
// brings back an app you stopped on purpose.

const pause = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

function createAutostart({ getSettings, podman, docker, wait = pause, now = Date.now, limitMs = 5 * 60000 }) {
  const report = { ranAt: 0, running: false, lines: [] };

  async function run() {
    const { podman: startPodman, apps } = getSettings().autostart;
    const left = new Map(apps.map((key) => [key, 0])); // key -> failed tries
    if (!startPodman && !left.size) return report;
    Object.assign(report, { ranAt: now(), running: true, lines: [] });
    const note = (ok, text) => report.lines.push({ ok, text });
    try {
      const wantsPodman = startPodman || apps.some((k) => !k.startsWith('docker:'));
      if (wantsPodman) {
        const machine = await podman.machineState();
        if (machine.state === 'stopped') {
          try {
            await podman.machineAction('start');
            note(true, 'Started Podman');
          } catch (e) {
            note(false, `Podman did not start: ${e.message}`);
          }
        }
      }
      const deadline = now() + limitMs;
      while (left.size) {
        const [p, d] = await Promise.all([podman.list().catch(() => ({ items: [] })), docker.list().catch(() => ({ items: [] }))]);
        const items = [...p.items, ...d.items];
        for (const key of [...left.keys()]) {
          const members = items.filter((i) => i.group === key);
          if (!members.length) continue;
          const name = members[0].groupLabel;
          if (members.some((m) => m.state === 'running')) {
            note(true, `${name} was already running`);
            left.delete(key);
            continue;
          }
          try {
            await (members[0].engine === 'docker' ? docker : podman).groupAction(members, 'start');
            note(true, `Started ${name}`);
            left.delete(key);
          } catch (e) {
            left.set(key, left.get(key) + 1);
            if (left.get(key) >= 3) {
              note(false, `${name} did not start: ${e.message}`);
              left.delete(key);
            }
          }
        }
        if (!left.size) break;
        if (now() > deadline) {
          for (const key of left.keys()) note(false, `${key.replace(/^docker:/, '')} was not found`);
          break;
        }
        await wait(5000);
      }
    } finally {
      report.running = false;
    }
    return report;
  }

  return { run, report };
}

module.exports = { createAutostart };
