export type StoredFile = {
  bytes: Uint8Array
  contentType: string
}

export interface FileStore {
  put(key: string, bytes: Uint8Array, contentType: string): Promise<void>
  get(key: string): Promise<StoredFile | null>
  head(key: string): Promise<boolean>
  delete(key: string): Promise<void>
}

export function r2Files(bucket: R2Bucket): FileStore {
  return {
    async put(key, bytes, contentType) {
      await bucket.put(key, bytes, { httpMetadata: { contentType } })
    },
    async get(key) {
      const object = await bucket.get(key)
      if (!object) return null
      return {
        bytes: new Uint8Array(await object.arrayBuffer()),
        contentType: object.httpMetadata?.contentType || 'image/jpeg',
      }
    },
    async head(key) {
      return (await bucket.head(key)) !== null
    },
    async delete(key) {
      await bucket.delete(key)
    },
  }
}
