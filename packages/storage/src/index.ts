export { openStore, STORAGE_BACKENDS, type StorageBackend, type StorageSettings } from './backends.ts';
export { createFileStore, MAX_PAGE } from './create-file-store.ts';
export {
  type ByteSource,
  type ListQuery,
  type OpenSource,
  passOver,
  rangeWithin,
  type StoreDriver,
  type WriteOptions,
} from './driver.ts';
export {
  BadKeyError,
  BadOptionError,
  BadSettingsError,
  FileExistsError,
  FileNotFoundError,
  FileStoreError,
  FileTooLargeError,
  RangeNotSatisfiableError,
  ReportFileError,
  StoreUnavailableError,
} from './errors.ts';
export type {
  ByteRange,
  FileBody,
  FileFacts,
  FilePage,
  FileStore,
  GetOptions,
  ListedFile,
  ListOptions,
  OpenFile,
  PassedOver,
  PutOptions,
  StoredFile,
} from './file-store.ts';
export { checkKey, type FileKey, type KeyPrefix, MAX_KEY_LENGTH, MAX_SEGMENT_LENGTH } from './keys.ts';
