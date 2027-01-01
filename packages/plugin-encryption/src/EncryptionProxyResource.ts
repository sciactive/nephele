import { pipeline, Readable } from 'node:stream';
import { basename } from 'node:path';
import type { Properties, Resource, User } from 'nephele';
import { InternalServerError, PropertyNotFoundError } from 'nephele';
import mime from 'mime';
import { fileTypeFromBuffer } from 'file-type';
import { BackPressureTransform } from '@sciactive/back-pressure-transform';

import type Plugin from './Plugin.js';
import { EncryptionProxyAdapter } from './EncryptionProxyAdapter.js';
import { EncryptionProxyProperties } from './EncryptionProxyProperties.js';

export class EncryptionProxyResource implements Resource {
  plugin: Plugin;
  adapter: EncryptionProxyAdapter;
  targetResource: Resource;
  baseUrl: URL;
  keys: { content: Buffer; name: Buffer; nameIV: Buffer };

  constructor(
    plugin: Plugin,
    adapter: EncryptionProxyAdapter,
    targetResource: Resource,
    baseUrl: URL,
    keys: { content: Buffer; name: Buffer; nameIV: Buffer },
  ) {
    this.plugin = plugin;
    this.adapter = adapter;
    this.targetResource = targetResource;
    this.baseUrl = baseUrl;
    this.keys = keys;
  }

  async shouldEncrypt() {
    if (!this.adapter.encryption) {
      return false;
    }

    if (await this.targetResource.exists()) {
      const properties = await this.targetResource.getProperties();

      try {
        const iv = await properties.get('nephele-encryption-iv');

        if (typeof iv !== 'string') {
          // This will happen if an upload is interrupted with an error. Rather
          // than cause the server to throw errors for the entire directory,
          // just consider it a non-encrypted resource.
          return false;
        }
      } catch (e: any) {
        if (e instanceof PropertyNotFoundError) {
          // Same here.
          return false;
        }
        throw e;
      }
    }

    const path = await this.targetResource.getCanonicalPath();
    return this.adapter.shouldEncryptPath(path);
  }

  async getLocks() {
    return await this.targetResource.getLocks();
  }

  async getLocksByUser(user: User) {
    return await this.targetResource.getLocksByUser(user);
  }

  async createLockForUser(user: User) {
    return await this.targetResource.createLockForUser(user);
  }

  async getProperties(): Promise<Properties> {
    const properties = await this.targetResource.getProperties();
    return new EncryptionProxyProperties(this.plugin, this, properties);
  }

  async getStream(range?: { start: number; end: number }) {
    if (!(await this.shouldEncrypt())) {
      return await this.targetResource.getStream(range);
    }

    const newRange = range ? { ...range } : undefined;

    // The encryption block size.
    const BLOCK_SIZE = 16;
    // How many bytes to read in first to start decrypting correctly.
    const BYTE_PREFIX = BLOCK_SIZE * 2;
    // How many bytes from the first byte read before sending to the stream.
    let offset = 0;
    // How many bytes to send to the stream.
    let byteLength = Infinity;
    // This needs to be true if the eof is not included in the range.
    let nonEOF = false;
    if (newRange) {
      byteLength = newRange.end - newRange.start + 1; // +1 because range is inclusive.

      // Make sure we read a whole number of blocks.
      if (isFinite(newRange.end) && newRange.end % BLOCK_SIZE) {
        newRange.end =
          newRange.end + (BLOCK_SIZE - (newRange.end % BLOCK_SIZE));
      }

      if (isFinite(newRange.end)) {
        const length = await this.targetResource.getLength();

        // Read one block-1 past the end to account for inclusive range.
        newRange.end += BLOCK_SIZE - 1;
        if (newRange.end > length - 1) {
          newRange.end = length - 1;
        } else if (newRange.end < length - 1) {
          nonEOF = true;
        }
      }

      // Make sure we start at the beginning of a block, and start before the
      // request to allow data to start decrypting correctly.
      if (newRange.start < BYTE_PREFIX) {
        offset = newRange.start;
        newRange.start = 0;
      } else {
        offset = (newRange.start % BLOCK_SIZE) + BYTE_PREFIX;
        newRange.start = newRange.start - offset;
      }
    }

    const properties = await this.targetResource.getProperties();
    const iv = await properties.get('nephele-encryption-iv');

    if (typeof iv !== 'string') {
      throw new InternalServerError(
        'Initialization vector not found. Cannot decrypt resource.',
      );
    }

    // TODO: handle a range request that ends at the end of the file.
    // (need to request the padding at the end)
    const stream = await this.targetResource.getStream(newRange);
    const cipher = await this.plugin.getDecryptedStream(
      this.keys.content,
      iv,
      stream,
      BLOCK_SIZE,
      nonEOF,
    );

    if (newRange) {
      // How many bytes we've discarded from the front of the encryption stream.
      let discarded = 0;
      // How many bytes we've sent to the output stream.
      let transmitted = 0;

      const output = new BackPressureTransform(async (chunk: Buffer) => {
        if (transmitted >= byteLength) {
          return;
        }

        let newChunk = chunk;
        if (discarded < offset) {
          if (discarded + chunk.length <= offset) {
            // Discard entire chunk.
            discarded += chunk.length;
            return;
          } else {
            // Discard part of the chunk.
            newChunk = chunk.subarray(offset - discarded);
            discarded = offset;
          }
        }

        if (newChunk.length) {
          if (transmitted + newChunk.length > byteLength) {
            // Truncate the chunk
            newChunk = newChunk.subarray(0, byteLength - transmitted);
          }

          transmitted += newChunk.length;

          return newChunk;
        }
      });

      pipeline(cipher, output.writable, (e: any) => {
        if (e) {
          output.readable.destroy(e);
        }
      });
      return output.readable;
    }

    return cipher;
  }

  async setStream(input: Readable, user: User, mediaType?: string) {
    if (!(await this.shouldEncrypt())) {
      return await this.targetResource.setStream(input, user, mediaType);
    }

    let streamForEncryption = input;

    const properties = await this.targetResource.getProperties();

    if (this.plugin.mediaTypes === 'save') {
      if (mediaType == null || mediaType === 'application/octet-stream') {
        // Need roughly 4kb to reliably determine the mime type.
        streamForEncryption = this.peekStream(input, 4100, async (head) => {
          try {
            const detected = await fileTypeFromBuffer(head);
            if (detected?.mime != null) {
              await properties.set(
                'nephele-encryption-media-type',
                `${detected.mime}`,
              );
            }
          } catch (e: any) {
            // Ignore all errors here.
          }
        });
      } else {
        await properties.set('nephele-encryption-media-type', `${mediaType}`);
      }
    }

    const { stream } = await this.plugin.getEncryptedStream(
      this.keys.content,
      streamForEncryption,
      async (iv: string) => {
        await properties.set('nephele-encryption-iv', iv);
      },
      async (paddingBytes: number) => {
        await properties.set(
          'nephele-encryption-padding-bytes',
          `${paddingBytes}`,
        );
      },
    );

    await this.targetResource.setStream(stream, user);
  }

  /**
   * Get, at most, `bytes` bytes from the beginning of the stream.
   *
   * Returns a readable stream that contains the entire stream, including the
   * head that is also returned to a callback.
   */
  peekStream(
    input: Readable,
    bytes: number,
    onHead: (head: Buffer) => void,
  ): Readable {
    const chunks: Buffer[] = [];
    let total = 0;
    // Yes, I named this variable this way on purpose. I've had some wine. ;)
    let hasGottenHead = false;

    const output = new BackPressureTransform((chunk) => {
      if (!hasGottenHead) {
        const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        chunks.push(buffer);
        total += buffer.length;
        if (total >= bytes) {
          hasGottenHead = true;
          onHead(Buffer.concat(chunks, bytes));
        }
      }
      return chunk;
    });

    output.readable.on('end', () => {
      if (!hasGottenHead) {
        hasGottenHead = true;
        onHead(Buffer.concat(chunks, bytes));
      }
    });

    pipeline(input, output.writable, (e: any) => {
      if (e) {
        output.readable.destroy(e);
      }
    });
    return output.readable;
  }

  async create(user: User) {
    return await this.targetResource.create(user);
  }

  async delete(user: User) {
    return await this.targetResource.delete(user);
  }

  async copy(destination: URL, baseUrl: URL, user: User) {
    return await this.targetResource.copy(
      await this.adapter.encryptUrl(destination),
      baseUrl,
      user,
    );
  }

  async move(destination: URL, baseUrl: URL, user: User) {
    const destinationUrl = await this.adapter.encryptUrl(destination);
    return await this.targetResource.move(destinationUrl, baseUrl, user);
  }

  async exists() {
    return this.targetResource.exists();
  }

  async getLength() {
    const length = await this.targetResource.getLength();

    if (!(await this.shouldEncrypt()) || (await this.isCollection())) {
      return length;
    }

    const properties = await this.targetResource.getProperties();
    let paddingBytes = 0;
    try {
      paddingBytes = parseInt(
        `${await properties.get('nephele-encryption-padding-bytes')}`,
      );
    } catch (e: any) {
      // Ignore error here.
    }

    return length - paddingBytes;
  }

  async getEtag() {
    return await this.targetResource.getEtag();
  }

  async getMediaType() {
    if (await this.isCollection()) {
      return null;
    }

    if (!(await this.shouldEncrypt())) {
      return await this.targetResource.getMediaType();
    }

    if (this.plugin.mediaTypes === 'save') {
      try {
        const properties = await this.targetResource.getProperties();
        const mediaTypeProp = await properties.get(
          'nephele-encryption-media-type',
        );
        // If it's not a string or it's empty, someone else is messing with OUR
        // prop and that's NOT COOL. Stop it. Get help.
        if (typeof mediaTypeProp === 'string' && mediaTypeProp.length > 0) {
          return mediaTypeProp;
        }
      } catch {
        // Ignore property read error and fall back to detection.
      }
    }

    if (
      this.plugin.mediaTypes === 'save' ||
      this.plugin.mediaTypes === 'calculate'
    ) {
      // Need roughly 4kb to reliably determine the mime type.
      const stream = await this.getStream({ start: 0, end: 4099 });
      try {
        const mediaTypeDetected = await new Promise<string>(
          (resolve, reject) => {
            // Need roughly 4kb to reliably determine the mime type.
            const _output = this.peekStream(stream, 4100, async (head) => {
              try {
                const detected = await fileTypeFromBuffer(head);
                if (detected?.mime != null) {
                  resolve(`${detected.mime}`);
                } else {
                  reject('No media type detected.');
                }
              } catch (e: any) {
                reject(e);
              }

              stream.destroy();
            });
          },
        );

        if (this.plugin.mediaTypes === 'save') {
          // Try to save the detected type.
          try {
            const properties = await this.targetResource.getProperties();
            await properties.set(
              'nephele-encryption-media-type',
              mediaTypeDetected,
            );
          } catch (e: any) {
            // Can't save. Oh well, just more work next time. Computing
            // resources are free so who cares, right?
          }
        }

        return mediaTypeDetected;
      } catch {
        // Ignore errors here. Fallback below.
      } finally {
        // Destroy read stream.
        if (!stream.destroyed) {
          stream.destroy();
        }
      }
    }

    if (
      this.plugin.mediaTypes === 'save' ||
      this.plugin.mediaTypes === 'calculate' ||
      this.plugin.mediaTypes === 'extension'
    ) {
      // Nothing has been detected, so we're going to last resort here. Just
      // guess mime type using file extension.
      const path = await this.getCanonicalPath();
      const mediaType = mime.getType(basename(path));
      if (!mediaType) {
        return 'application/octet-stream';
      } else if (Array.isArray(mediaType)) {
        return typeof mediaType[0] === 'string'
          ? mediaType[0]
          : 'application/octet-stream';
      } else if (typeof mediaType === 'string') {
        return mediaType;
      } else {
        return 'application/octet-stream';
      }
    }

    // We'll get here if mediaTypes is set to "ignore".
    return 'application/octet-stream';
  }

  async getCanonicalName() {
    const filename = await this.targetResource.getCanonicalName();
    const path = await this.targetResource.getCanonicalPath();
    return filename.startsWith('_E_') && this.adapter.shouldEncryptPath(path)
      ? await this.plugin.getDecryptedFilename(
          this.keys.name,
          this.keys.nameIV,
          filename,
        )
      : filename;
  }

  async getCanonicalPath() {
    const path = await this.targetResource.getCanonicalPath();
    return await this.adapter.decryptPath(path);
  }

  async getCanonicalUrl() {
    const url = await this.targetResource.getCanonicalUrl();
    return await this.adapter.decryptUrl(url);
  }

  async isCollection() {
    return await this.targetResource.isCollection();
  }

  async getInternalMembers(user: User) {
    const resources = await this.targetResource.getInternalMembers(user);
    return resources.map(
      (resource) =>
        new EncryptionProxyResource(
          this.plugin,
          this.adapter,
          resource,
          this.baseUrl,
          this.keys,
        ),
    );
  }
}
