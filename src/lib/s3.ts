import { CreateBucketCommand, GetObjectCommand, HeadObjectCommand, PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { env } from './env';

// Files (photos, admit cards, sheet images) live in S3-compatible object storage, never in the database.
export const s3 = new S3Client({
  endpoint: env('S3_URL', 'http://127.0.0.1:8333'),
  region: 'us-east-1',
  forcePathStyle: true,
  credentials: { accessKeyId: env('S3_KEY', 'dev'), secretAccessKey: env('S3_SECRET', 'dev') },
});
export const BUCKET = env('S3_BUCKET', 'parikshahub');

export async function ensureBucket() {
  await s3.send(new CreateBucketCommand({ Bucket: BUCKET })).catch((e) => {
    if (!/BucketAlready(OwnedByYou|Exists)/.test(e.name)) throw e;
  });
}
export const putObject = (Key: string, Body: Buffer | string, ContentType = 'application/octet-stream') =>
  s3.send(new PutObjectCommand({ Bucket: BUCKET, Key, Body, ContentType }));
export async function getObject(Key: string) {
  const r = await s3.send(new GetObjectCommand({ Bucket: BUCKET, Key }));
  return Buffer.from(await r.Body!.transformToByteArray());
}
export const headObject = (Key: string) => s3.send(new HeadObjectCommand({ Bucket: BUCKET, Key })).then(() => true, () => false);
