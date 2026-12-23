import { Client } from 'ssh2';
import type { SshExecResult, SshExecutor, SshTarget } from '../types/index.js';

export class NodeSshExecutor implements SshExecutor {
  readonly mode = 'native-ssh2' as const;

  exec(target: SshTarget, command: string, timeoutMs = 60_000): Promise<SshExecResult> {
    const start = Date.now();
    return new Promise((resolve) => {
      const conn = new Client();
      let settled = false;
      let stdout = '';
      let stderr = '';

      const finish = (result: Omit<SshExecResult, 'durationMs'>) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        try {
          conn.end();
        } catch {
          // ignore
        }
        resolve({ ...result, durationMs: Date.now() - start });
      };

      const timer = setTimeout(() => {
        finish({
          success: false,
          code: -1,
          stdout,
          stderr: stderr + `\n[Timeout] SSH 命令执行超过 ${timeoutMs}ms`
        });
      }, timeoutMs);

      conn.on('ready', () => {
        conn.exec(command, (err, stream) => {
          if (err) {
            return finish({
              success: false,
              code: -1,
              stdout,
              stderr: err.message
            });
          }
          stream.on('close', (code: number | null) => {
            const exitCode = code ?? 0;
            finish({
              success: exitCode === 0,
              code: exitCode,
              stdout,
              stderr
            });
          });
          stream.on('data', (chunk: Buffer) => {
            stdout += chunk.toString('utf8');
          });
          stream.stderr.on('data', (chunk: Buffer) => {
            stderr += chunk.toString('utf8');
          });
        });
      });

      conn.on('error', (err) => {
        finish({
          success: false,
          code: -1,
          stdout,
          stderr: `SSH 连接失败: ${err.message}`
        });
      });

      const connectConfig: Record<string, unknown> = {
        host: target.host,
        port: target.port,
        username: target.username,
        readyTimeout: 15_000
      };

      if (target.authType === 'private_key') {
        connectConfig.privateKey = target.secret;
      } else {
        connectConfig.password = target.secret;
      }

      conn.connect(connectConfig);
    });
  }
}
