import {
  scrypt,
  randomFill,
  createCipheriv,
  createDecipheriv,
  createHash,
} from 'node:crypto';
import { pipeline, type Readable } from 'node:stream';
import type { Request } from 'express';
import type { Plugin as PluginInterface, AuthResponse, Adapter } from 'nephele';
import { UnauthorizedError, InternalServerError } from 'nephele';
import { parse as basicAuthParse } from 'basic-auth';
import base85 from 'base85';
import { BackPressureTransform } from '@sciactive/back-pressure-transform';

import { EncryptionProxyAdapter } from './EncryptionProxyAdapter.js';

function escapeRegExp(input: string) {
  return input.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function makeRegex(find: string) {
  return new RegExp(escapeRegExp(find), 'g');
}

const Z85_CONVERSIONS: [string, string, RegExp, RegExp][] = [
  ['/', '_'],
  ['<', '`'],
  ['>', '~'],
  [':', ';'],
  ['?', "'"],
  ['*', '\xBF'],
  ['.', '\xA1'],
].map(([from, to]) => [from, to, makeRegex(from), makeRegex(to)]);

export type PluginConfig = {
  /**
   * The salt used to generate encryption keys.
   *
   * It should be a long random string. You can generate one with `npx uuid`.
   */
  salt: string;
  /**
   * The salt used to generate filename encryption keys.
   *
   * It should be different than the other salts.
   */
  filenameSalt: string;
  /**
   * The salt used to generate filename initialization vectors.
   *
   * It should be different than the other salts.
   */
  filenameIVSalt: string;
  /**
   * The encoding to use for filenames ('base64' or 'ascii85').
   *
   * Filenames are encrypted into a cyphertext, which is raw binary data. File
   * systems don't expect raw binary as file names though, so it needs to be
   * encoded. This plugin offers two encodings, each suitable to different
   * scenarios.
   *
   * Base64, actually Base64URL, is suitable for all file systems and web-based
   * storage backends (like Amazon S3, Azure Blob Store, etc). It incurs an
   * overhead of roughly 35%.
   *
   * Ascii85, actually a modified version of Z85, is suitable for almost all
   * file systems (ext4, NTFS, exFAT, Btrfs, etc). Unlike what the name implies,
   * it does use Ascii characters above 127, so it is not suitable for file
   * systems which expect only valid UTF-8 names. It is also not suitable for
   * web-based storage backends. It incurs an overhead of roughly 25%, so you
   * can use this if your adapter supports it to allow files with longer
   * filenames to be uploaded.
   */
  filenameEncoding?: 'base64' | 'ascii85';
  /**
   * A password to use globally instead of user passwords.
   *
   * The reason you'd want to use this is if you trust the environment your
   * Nephele server is running in, but you don't trust the environment your data
   * backend is running in. For example, if you are running Nephele in a server
   * in your home, but you are using Amazon S3 as your storage backend.
   *
   * If you use this option, it is no longer required that a user be logged in.
   * Additionally, if a user changes their password, they can still access their
   * files.
   *
   * You can set this to a long, random string, just like `salt`. You can
   * generate one with `npx uuid`.
   */
  globalPassword?: string;
  /**
   * What to do about file media types.
   *
   * "calculate" will read the first 4kb of the file from the underlying store
   * every time the media type is requested. This is the safest option when you
   * need media types, but it can be slow and resource intensive.
   *
   * "save" will save the media type in the resource's properties. This means
   * that an attacker who has access to your files will have more information
   * than you probably want about your files. (It's a lot easier to run a brute
   * force attack when you know what the first few bytes of a file should be.)
   * However, if you need very fast support for media types, that might be
   * acceptable to you.
   *
   * "extension" will guess the media type based on the file extension. This is
   * an ok compromise if you need fast media types, but cannot save them.
   *
   * "ignore" just reports every file as "application/octet-stream" (the default
   * type). This is very fast, but will cause most clients to display the files
   * in a very generic way (no thumbnails, no ability to open it in the right
   * application, etc).
   */
  mediaTypes?: 'calculate' | 'save' | 'extension' | 'ignore';
  /**
   * A list of glob patterns to exclude from the encryption/decryption process.
   */
  exclude?: string[];
};

/**
 * Nephele encryption plugin.
 *
 * This plugin encrypts filenames and file contents.
 */
export default class Plugin implements PluginInterface {
  baseUrl?: URL;
  salt: string;
  filenameSalt: string;
  filenameIVSalt: string;
  filenameEncoding: 'base64' | 'ascii85' = 'base64';
  globalPassword?: string;
  mediaTypes: 'calculate' | 'save' | 'extension' | 'ignore' = 'calculate';
  exclude: string[] = [];
  algorithm = 'aes-256-cbc';

  constructor({
    salt,
    filenameSalt,
    filenameIVSalt,
    filenameEncoding,
    globalPassword,
    mediaTypes,
    exclude,
  }: PluginConfig) {
    this.salt = salt;
    this.filenameSalt = filenameSalt;
    this.filenameIVSalt = filenameIVSalt;
    if (filenameEncoding != null) {
      this.filenameEncoding = filenameEncoding;
    }
    if (globalPassword != null) {
      this.globalPassword = globalPassword;
    }
    if (mediaTypes != null) {
      this.mediaTypes = mediaTypes;
    }
    if (exclude != null) {
      this.exclude = exclude;
    }
  }

  async prepareAdapter(
    request: Request,
    _response: AuthResponse,
    adapter: Adapter,
  ) {
    if (!this.baseUrl) {
      return;
    }
    const baseUrl = this.baseUrl;

    let password: string;

    if (this.globalPassword == null) {
      const authorization = request.get('Authorization');

      if (!authorization) {
        return;
      }

      const auth = basicAuthParse(authorization);
      if (!auth || auth.pass.trim() === '') {
        throw new UnauthorizedError(
          'Authentication is required to use this server.',
        );
      }

      password = auth.pass.trim();
    } else {
      password = this.globalPassword;
    }

    // Generate a cryptographic hash of the password for the filename key
    // generation. The filename key is much more likely to be broken than the
    // content key, because of the reuse of the IV over and over. Therefore,
    // it would be better to hash it even more.
    const namePasswordHash = createHash('sha-224').update(password).digest();
    // Do the same to that hash for the IV generation.
    const nameIVHash = createHash('sha-224').update(namePasswordHash).digest();

    const keys = {
      // This key is used for file contents.
      content: await new Promise<Buffer>((resolve, reject) => {
        scrypt(password, Buffer.from(this.salt), 32, (err, key) => {
          if (err) {
            reject(err);
            return;
          }
          resolve(key);
        });
      }),

      // This key is used for filenames.
      name: await new Promise<Buffer>((resolve, reject) => {
        scrypt(
          namePasswordHash,
          Buffer.from(this.filenameSalt),
          32,
          (err, key) => {
            if (err) {
              reject(err);
              return;
            }
            resolve(key);
          },
        );
      }),

      // This initialization vector is used for filenames.
      nameIV: await new Promise<Buffer>((resolve, reject) => {
        scrypt(nameIVHash, Buffer.from(this.filenameIVSalt), 16, (err, key) => {
          if (err) {
            reject(err);
            return;
          }
          resolve(key);
        });
      }),
    };

    return new EncryptionProxyAdapter(this, adapter, keys, baseUrl);
  }

  async beforeAuth(_request: Request, response: AuthResponse) {
    if (response.locals.adapter instanceof EncryptionProxyAdapter) {
      response.locals.adapter.encryption = false;
    }
  }

  async begin(request: Request, response: AuthResponse) {
    if (
      request.method === 'OPTIONS' &&
      request.path === response.locals.baseUrl.pathname
    ) {
      return;
    }

    if (!this.baseUrl) {
      throw new InternalServerError(
        'Encryption plugin was not provided baseUrl.',
      );
    }

    if (response.locals.adapter instanceof EncryptionProxyAdapter) {
      if (this.globalPassword != null) {
        response.locals.adapter.encryption = true;
      } else {
        const authorization = request.get('Authorization');

        if (authorization) {
          response.locals.adapter.encryption = true;
        }
      }
    }
  }

  escapeFilename(filename: Buffer) {
    if (this.filenameEncoding === 'ascii85') {
      let result = base85.encode(filename);
      for (let [_from, to, from] of Z85_CONVERSIONS) {
        result = result.replace(from, to);
      }
      return result;
    } else {
      return filename.toString('base64url');
    }
  }

  unescapeFilename(filename: string) {
    if (this.filenameEncoding === 'ascii85') {
      let result = filename;
      for (let [from, _to, _from, to] of Z85_CONVERSIONS) {
        result = result.replace(to, from);
      }
      return base85.decode(result) as Buffer;
    } else {
      return Buffer.from(filename, 'base64url');
    }
  }

  async getEncryptedFilename(
    key: Buffer,
    iv: Buffer,
    filename: string,
  ): Promise<string> {
    const cipher = createCipheriv(this.algorithm, key, iv);

    let output = Buffer.from([]);
    const promise = new Promise((resolve, reject) => {
      cipher.on('error', reject);

      cipher.on('data', (chunk) => (output = Buffer.concat([output, chunk])));

      cipher.on('end', resolve);
    });

    cipher.write(filename, 'utf8');
    cipher.end();

    await promise;

    return '_E_' + this.escapeFilename(output);
  }

  async getDecryptedFilename(
    key: Buffer,
    iv: Buffer,
    filename: string,
  ): Promise<string> {
    const decipher = createDecipheriv(this.algorithm, key, iv);

    let output = Buffer.from([]);
    const promise = new Promise((resolve, reject) => {
      decipher.on('error', reject);

      decipher.on('data', (chunk) => (output = Buffer.concat([output, chunk])));

      decipher.on('end', resolve);
    });

    decipher.write(this.unescapeFilename(filename.replace(/^_E_/, '')));
    decipher.end();

    await promise;

    return output.toString('utf8');
  }

  async getEncryptedStream(
    key: Buffer,
    stream: Readable,
    ivCallback: (iv: string) => Promise<void>,
    doneCallback: (paddingBytes: number) => void,
  ) {
    const iv = await new Promise<Buffer>((resolve, reject) => {
      randomFill(Buffer.alloc(16), (err, buf) => {
        if (err) {
          reject(err);
          return;
        }
        resolve(buf);
      });
    });

    await ivCallback(iv.toString('base64'));

    let streamLength = 0;
    let cipherLength = 0;
    let doneCalled = false;

    // We need to count the input bytes and output bytes in order to know how
    // much padding was added by using the block cipher as a stream cipher. At
    // the end, we report back how many padding bytes were added.

    const handleDone = () => {
      if (doneCalled) {
        return;
      }
      doneCalled = true;
      Promise.resolve(doneCallback(cipherLength - streamLength)).catch(() => {
        // Ignore errors here.
      });
    };

    const streamWithCounter = new BackPressureTransform(async (chunk) => {
      streamLength += chunk?.length ?? 0;
      return chunk;
    });

    const cipher = createCipheriv(this.algorithm, key, iv);

    const cipherWithCounter = new BackPressureTransform(async (chunk) => {
      cipherLength += chunk?.length ?? 0;
      return chunk;
    });

    // Pipe input stream to streamWithCounter.writable
    pipeline(stream, streamWithCounter.writable, (err) => {
      if (err && !streamWithCounter.readable.destroyed) {
        streamWithCounter.readable.destroy(err);
      }
    });

    // Pipe streamWithCounter.readable to cipher
    // Pipe cipher to cipherWithCounter.writable
    pipeline(
      streamWithCounter.readable,
      cipher,
      cipherWithCounter.writable,
      (err) => {
        if (err) {
          if (!cipherWithCounter.readable.destroyed) {
            cipherWithCounter.readable.destroy(err);
          }
          if (!stream.destroyed) {
            stream.destroy(err);
          }
        }
      },
    );

    cipherWithCounter.readable.once('close', handleDone);

    return {
      stream: cipherWithCounter.readable,
      iv: iv.toString('base64'),
    };
  }

  async getDecryptedStream(
    key: Buffer,
    iv: string,
    stream: Readable,
    BLOCK_SIZE: number,
    nonEOF: boolean,
  ) {
    const ivBuffer = Buffer.from(iv, 'base64');
    if (ivBuffer.length !== BLOCK_SIZE) {
      throw new Error(
        `Invalid IV byte length: expected ${BLOCK_SIZE}, got ${ivBuffer.length}`,
      );
    }

    const decipher = createDecipheriv(
      this.algorithm,
      key,
      new Uint8Array(ivBuffer),
    );

    // This means the range will not include the end of the file.
    if (nonEOF) {
      decipher.setAutoPadding(false);
    }

    pipeline(stream, decipher, (e: any) => {
      if (e && e.code !== 'ERR_STREAM_PREMATURE_CLOSE') {
        console.error(`Decryption Error: ${e.message}`);
      }
    });

    return decipher;
  }
}
