import { spawn } from 'node:child_process';
import { ids, groupname, gids } from 'userid';
import type { User as UserInterface } from 'nephele';
import {
  BadRequestError,
  ForbiddenError,
  InternalServerError,
  UnauthorizedError,
} from 'nephele';

export default class User implements UserInterface {
  username: string;
  groupname?: string;
  uid?: number;
  gid?: number;
  gids?: number[];

  private authenticated = false;

  constructor({ username }: { username: string }) {
    this.username = username;
    try {
      const { uid, gid } = ids(username);
      this.uid = uid;
      this.gid = gid;
      this.groupname = groupname(gid);
      this.gids = gids(username);
    } catch (e: any) {
      if (e.message.includes('username not found')) {
        this.uid = undefined;
        this.gid = undefined;
        this.groupname = undefined;
        this.gids = undefined;
      }
    }
  }

  async authenticate(password: string, remoteHost: string = '127.0.0.1') {
    if (this.authenticated) {
      return;
    }

    return await new Promise<void>(async (resolve, reject) => {
      try {
        // Try with the authenticate-pam module first.
        const { default: pam } = await import('authenticate-pam');

        pam.authenticate(
          this.username,
          password,
          (err?: string) => {
            if (err) {
              reject(new UnauthorizedError(err));
            } else {
              this.authenticated = true;
              resolve();
            }
          },
          { serviceName: 'login', remoteHost },
        );
      } catch (e: any) {
        if (e.code === 'ERR_MODULE_NOT_FOUND') {
          // Not installed. Try with pamtester instead.
          try {
            await this.authenticateWithPamtester(password);
            resolve();
          } catch (e: any) {
            reject(e);
          }
        }
        reject(e);
      }
    });
  }

  private async authenticateWithPamtester(password: string) {
    if (typeof this.username !== 'string' || typeof password !== 'string') {
      throw new BadRequestError('Username and password must be strings.');
    }

    const username = this.username.trim();
    // Btw, disallowing "-" as a leading character is important. It prevents
    // the username from being interpreted as an option. Don't remove that
    // check. If it breaks with your usernames, then Nephele with pamtester
    // can't work safely on your setup.
    if (!username.match(/^[A-Za-z0-9._@][A-Za-z0-9._@\\-]{0,255}$/)) {
      throw new BadRequestError('Invalid username format.');
    }

    if (
      password.includes('\0') ||
      password.includes('\n') ||
      password.includes('\r')
    ) {
      throw new BadRequestError('Invalid password.');
    }

    return new Promise<void>((resolve, reject) => {
      const child = spawn('pamtester', ['nephele', username, 'authenticate'], {
        shell: false,
        stdio: ['pipe', 'pipe', 'pipe'],
      });

      let stderr = '';
      let passwordSent = false;
      let done = false;

      const timer = setTimeout(() => {
        if (done) {
          return;
        }
        done = true;
        // Pretend to be the IDF.
        child.kill('SIGKILL');
        reject(new InternalServerError('pamtester timed out.'));
      }, 10000);

      const sendPasswordToPrompt = (chunk: any) => {
        if (passwordSent) {
          return;
        }
        const text = chunk.toString('utf8');
        if (`${text}`.match(/password/i)) {
          passwordSent = true;
          child.stdin.write(`${password}\n`);
          child.stdin.end();
        }
      };

      child.stdout.on('data', sendPasswordToPrompt);
      child.stderr.on('data', (chunk) => {
        stderr += chunk.toString('utf8');
        sendPasswordToPrompt(chunk);
      });

      child.on('error', (err) => {
        if (done) {
          return;
        }
        done = true;
        clearTimeout(timer);
        reject(new InternalServerError(`pamtester failed.`));
      });

      child.on('close', (code) => {
        if (done) {
          return;
        }
        done = true;
        clearTimeout(timer);

        if (code === 1 || stderr.match(/authentication fail/i)) {
          reject(new UnauthorizedError(`Authentication failure.`));
        } else if (code === 0) {
          resolve();
        } else {
          reject(
            new InternalServerError(`pamtester exited with code ${code}.`),
          );
        }
      });
    });
  }

  async checkUID(allowedUIDs: string[]) {
    if (this.uid == null) {
      throw new UnauthorizedError('Unknown user.');
    }

    for (let range of allowedUIDs) {
      const parts = range.split('-');

      if (parts.length < 1 || parts.length > 2) {
        throw new Error('allowedUIDs settings is misconfigured!');
      }

      if (
        (parts.length === 1 && this.uid === parseInt(parts[0])) ||
        (parts.length === 2 &&
          this.uid >= parseInt(parts[0]) &&
          this.uid <= parseInt(parts[1]))
      ) {
        return;
      }
    }

    throw new ForbiddenError('You are not allowed to log in.');
  }
}
