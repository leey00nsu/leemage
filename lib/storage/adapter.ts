/**
 * Storage Adapter Interface
 *
 * Defines the contract that all storage provider implementations must follow.
 */

import { StorageProvider } from "./types";
import type { Readable } from "node:stream";

export interface CreatePresignedUrlOptions {
  objectName: string;
  contentType: string;
  contentLength?: number;
  expiresInMinutes?: number;
  expiresAt?: Date;
}

export interface PresignedUrlResult {
  presignedUrl: string;
  objectUrl: string;
  expiresAt: Date;
}

export interface ObjectMetadata {
  size: number;
  revision: string;
}

export interface DeleteObjectsResult {
  deleted: string[];
  failed: string[];
}

export const MAX_DELETE_OBJECTS = 1000;

export interface StorageAdapter {
  readonly provider: StorageProvider;

  createReadAccess(
    objectName: string,
  ): Promise<{ url: string; release?: () => Promise<void> }>;
  getObjectSize(objectName: string): Promise<number>;
  getObjectMetadata(objectName: string): Promise<ObjectMetadata>;
  promoteObject(
    sourceObjectName: string,
    destinationObjectName: string,
    sourceRevision: string,
  ): Promise<void>;

  /**
   * Creates a presigned URL for uploading a file directly to storage.
   */
  createPresignedUploadUrl(
    options: CreatePresignedUrlOptions,
  ): Promise<PresignedUrlResult>;

  /**
   * Downloads an object from storage and returns its contents as a Buffer.
   */
  downloadObject(objectName: string): Promise<Buffer>;

  /**
   * Uploads a file to storage and returns the object URL.
   */
  uploadObject(
    objectName: string,
    buffer: Buffer,
    contentType: string,
  ): Promise<string>;
  uploadObjectStream(
    objectName: string,
    body: Readable,
    contentType: string,
    contentLength: number,
  ): Promise<void>;

  /**
   * Deletes an object from storage.
   */
  deleteObject(objectName: string): Promise<void>;

  /** Deletes in provider batches, reporting per-object failures for retries. */
  deleteObjects(objectNames: string[]): Promise<DeleteObjectsResult>;

  /**
   * Returns the public URL for an object.
   */
  getObjectUrl(objectName: string): string;

  /**
   * Checks if the adapter is properly configured with required credentials.
   */
  isConfigured(): boolean;
}
