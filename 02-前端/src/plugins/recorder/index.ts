/**
 * 对局记录插件统一出口。
 * app 层只从这里 import，避免依赖插件内部文件布局。
 */
export { RunRecorder } from './recorder';
export type { RecorderOptions } from './recorder';
export {
  ResilientRecordStore,
  readRecorderEnabled,
  writeRecorderEnabled,
} from './storage';
export {
  buildRunSummary,
  createEmptyRunRecord,
  createExportBundle,
  renderBundleMarkdown,
  renderRecordMarkdown,
} from './model';
export {
  RECORDER_MAX_RECORDS,
  RECORDER_SCHEMA,
  RECORDER_SCHEMA_VERSION,
  RECORDER_VERSION,
} from './types';
export type {
  BagEntry,
  BoardSnapshot,
  CardDecisionEntry,
  CardCatalogEntry,
  EventEntry,
  InputEntry,
  LevelInitialSnapshot,
  LevelRecording,
  RecorderBuildMeta,
  RecorderError,
  RecorderStatus,
  RecordStore,
  RunRecord,
  RunSummary,
} from './types';
