import { describe, expect, it } from 'vitest';

import { renderLaunchdService, renderSystemdSchedule, renderSystemdService } from './service-definition.js';

describe('service definition rendering', () => {
  it('escapes launchd XML without changing argument boundaries', () => {
    const plist = renderLaunchdService({
      label: 'com.example.a&b',
      programArguments: ['/opt/Node & Tools/node', '/tmp/<launcher>.js'],
      workingDirectory: '/tmp/a & b',
      environment: { HOME: '/tmp/a & b' },
      standardOutputPath: '/tmp/a & b/out.log',
      standardErrorPath: '/tmp/a & b/err.log',
    });

    expect(plist).toContain('<string>com.example.a&amp;b</string>');
    expect(plist).toContain('<string>/opt/Node &amp; Tools/node</string>');
    expect(plist).toContain('<string>/tmp/&lt;launcher&gt;.js</string>');
  });

  it('quotes systemd arguments and values containing whitespace', () => {
    const unit = renderSystemdService({
      programArguments: ['/opt/Node Tools/node', '/tmp/host launcher.js'],
      workingDirectory: '/tmp/a b',
      environment: { HOME: '/tmp/a b' },
      standardOutputPath: '/tmp/a b/out.log',
      standardErrorPath: '/tmp/a b/err.log',
      wantedBy: 'default.target',
    });

    expect(unit).toContain('ExecStart="/opt/Node Tools/node" "/tmp/host launcher.js"');
    expect(unit).toContain('WorkingDirectory="/tmp/a b"');
    expect(unit).toContain('Environment="HOME=/tmp/a b"');
  });

  it('schedules a run at an interval instead of keeping the program alive', () => {
    const input = {
      programArguments: ['/opt/My Tools/check', 'run'],
      workingDirectory: '/tmp/a b',
      environment: { HOME: '/tmp/a b' },
      standardOutputPath: '/tmp/out.log',
      standardErrorPath: '/tmp/out.log',
      everySeconds: 300,
    };
    const plist = renderLaunchdService({ ...input, label: 'com.example.check' });
    expect(plist).toContain(
      '<key>RunAtLoad</key>\n    <true/>\n    <key>StartInterval</key>\n    <integer>300</integer>',
    );
    expect(plist).not.toContain('KeepAlive');

    const { service, timer } = renderSystemdSchedule({ ...input, description: 'Example check' });
    expect(service).toContain('Type=oneshot\nExecStart="/opt/My Tools/check" run');
    expect(service).toContain('Environment="HOME=/tmp/a b"');
    expect(service).not.toContain('Restart=');
    // Counted from when a run ended, however it ended, so a failed run is followed by another.
    expect(timer).toContain('OnUnitInactiveSec=300');
    expect(timer).toContain('WantedBy=timers.target');
  });
});
