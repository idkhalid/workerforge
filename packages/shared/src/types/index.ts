export type MigrationMode = "deterministic" | "ai_assisted";

export interface MigrationConfig {
  mode: MigrationMode;
  ai?: {
    enabled: boolean;
    provider?: string;
    model?: string;
  };
}

export type SourceType = "zip" | "github";

export type SupportedLanguage =
  | "html"
  | "css"
  | "javascript"
  | "typescript"
  | "php"
  | "sql"
  | "json"
  | "markdown"
  | "other";

export type FrameworkId =
  | "static"
  | "vanilla-js"
  | "php-native"
  | "node"
  | "express"
  | "react"
  | "vue"
  | "laravel"
  | "nextjs"
  | "unknown";

export type AdapterPriority = "P0" | "P1" | "P2" | "P3";

export type CompatibilityClassification =
  | "compatible"
  | "requires_migration"
  | "unsupported";

export type IssueSeverity = "info" | "warning" | "error" | "critical";

export type IssueCategory =
  | "runtime"
  | "dependency"
  | "database"
  | "storage"
  | "session"
  | "filesystem"
  | "routing"
  | "syntax"
  | "framework";

export interface CompatibilityIssue {
  id: string;
  filePath: string;
  line?: number;
  column?: number;
  detectedFeature: string;
  classification: CompatibilityClassification;
  severity: IssueSeverity;
  category: IssueCategory;
  explanation: string;
  suggestedSolution: string;
  deterministicMigrationAvailable: boolean;
  aiMigrationAvailable: boolean;
}

export interface ScannedFile {
  relativePath: string;
  sizeBytes: number;
  sha256: string;
  language: SupportedLanguage;
  isBinary: boolean;
  content?: string;
  binaryBase64?: string;
}

export interface DetectedDependency {
  name: string;
  version: string;
  ecosystem: "npm" | "composer";
  isDev: boolean;
  workersCompatible:
    | "compatible"
    | "nodejs_compat"
    | "requires_replacement"
    | "unsupported"
    | "unknown";
  notes?: string;
}

export interface DetectedRoute {
  method: string;
  path: string;
  sourceFile: string;
  handlerDescription: string;
  isStatic: boolean;
}

export interface DatabaseMappingSuggestion {
  sourceEngine: "mysql" | "postgresql" | "sqlite" | "redis" | "unknown";
  targetService: "d1" | "hyperdrive" | "external_redis" | "kv";
  detectedTables: string[];
  sqlFiles: string[];
  dialectNotes: string[];
  generatedD1MigrationSql?: string;
  warnings: string[];
}

export interface StorageMappingSuggestion {
  sourceType: "local_filesystem" | "file_upload" | "session_storage";
  targetService: "r2" | "cookie_session" | "durable_objects";
  detectedLocations: Array<{
    filePath: string;
    line?: number;
    construct: string;
  }>;
  explanation: string;
}

export interface DetectionResult {
  adapterId: FrameworkId;
  adapterName: string;
  detected: boolean;
  confidence: "high" | "medium" | "low";
  priority: AdapterPriority;
  evidence: string[];
}

export interface ProjectContext {
  projectId: string;
  projectName: string;
  rootDir?: string;
  files: ScannedFile[];
  languages: Record<SupportedLanguage, number>;
  primaryFramework: FrameworkId;
  detectedFrameworks: DetectionResult[];
  dependencies: DetectedDependency[];
  entrypoints: string[];
  config: MigrationConfig;
}

export interface AnalysisResult {
  projectId: string;
  detectedLanguages: Record<SupportedLanguage, number>;
  primaryFramework: FrameworkId;
  frameworks: DetectionResult[];
  dependencies: DetectedDependency[];
  entrypoints: string[];
  routes: DetectedRoute[];
  issues: CompatibilityIssue[];
  issueCounts: {
    compatible: number;
    requiresMigration: number;
    unsupported: number;
  };
  databaseMappings: DatabaseMappingSuggestion[];
  storageMappings: StorageMappingSuggestion[];
  summary: string;
}

export interface RequiredWorkersBindings {
  staticAssets: boolean;
  nodejsCompat: boolean;
  spaFallback: boolean;
  d1Databases: Array<{ binding: string; databaseName: string }>;
  hyperdriveConfigs: Array<{ binding: string }>;
  r2Buckets: Array<{ binding: string; bucketName: string }>;
  kvNamespaces: Array<{ binding: string }>;
  durableObjects: Array<{ binding: string; className: string }>;
  envVars: string[];
}

export type TaskStrategy =
  | "deterministic"
  | "static_copy"
  | "template_generate"
  | "ai_semantic"
  | "manual_review";

export interface MigrationTaskSpec {
  id: string;
  title: string;
  sourceFile?: string;
  targetFile: string;
  strategy: TaskStrategy;
  description: string;
  adapterId: FrameworkId;
  relatedIssueIds: string[];
}

export interface MigrationPlan {
  projectId: string;
  adapterId: FrameworkId;
  mode: MigrationMode;
  tasks: MigrationTaskSpec[];
  bindings: RequiredWorkersBindings;
  manualActionItems: string[];
}

export interface FileTransformationPatch {
  targetFile: string;
  sourceFile?: string;
  operation: "create" | "modify" | "copy";
  content: string;
  binaryBase64?: string;
  appliedBy: "deterministic" | "ai" | "generator";
  ruleIds: string[];
  notes: string[];
  requiresManualReview: boolean;
}

export interface TransformationLogEntry {
  timestamp: string;
  stage: string;
  level: "info" | "warn" | "error";
  message: string;
  filePath?: string;
  details?: Record<string, unknown>;
}

export interface AIUsageRecord {
  provider: string;
  model: string;
  taskId: string;
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  durationMs: number;
  succeeded: boolean;
  errorMessage?: string;
}

export interface TransformationResult {
  patches: FileTransformationPatch[];
  logs: TransformationLogEntry[];
  unresolvedIssues: CompatibilityIssue[];
  aiTasksAttempted: number;
  aiTasksSucceeded: number;
  aiTasksFallback: number;
  aiUsage: AIUsageRecord[];
}

export interface ValidationCheckResult {
  name: string;
  passed: boolean;
  severity: "error" | "warning" | "info";
  message: string;
  output?: string;
}

export interface ValidationResult {
  valid: boolean;
  wranglerDryRunPassed: boolean;
  runtimeCheckPassed: boolean;
  sandboxDriver: "docker" | "process";
  checks: ValidationCheckResult[];
  durationMs: number;
}

export interface FileDiffEntry {
  sourceFile?: string;
  targetFile: string;
  status: "added" | "modified" | "copied" | "manual_review";
  appliedBy: "deterministic" | "ai" | "generator";
  unifiedDiff: string;
  additions: number;
  deletions: number;
}

export interface FrameworkAdapter {
  id: FrameworkId;
  name: string;
  priority: AdapterPriority;
  supportedFeatures: string[];
  unsupportedFeatures: string[];
  detect(project: ProjectContext): Promise<DetectionResult>;
  analyze(project: ProjectContext): Promise<AnalysisResult>;
  plan(project: ProjectContext, analysis?: AnalysisResult): Promise<MigrationPlan>;
  transform(
    project: ProjectContext,
    plan: MigrationPlan
  ): Promise<TransformationResult>;
  validate(
    project: ProjectContext,
    generatedFiles?: Map<string, string>
  ): Promise<ValidationResult>;
}

/**
 * Decoupled AI task and service interfaces so @workerforge/core NEVER imports @workerforge/ai.
 */
export interface AIMigrationTaskInput {
  taskId: string;
  sourceFile: string;
  targetFile: string;
  sourceLanguage: SupportedLanguage;
  redactedSourceCode: string;
  deterministicBaselineCode?: string;
  issues: CompatibilityIssue[];
  bindings: RequiredWorkersBindings;
  instructions: string;
}

export interface AIStructuredPatchOutput {
  targetFile: string;
  transformedCode: string;
  explanation: string;
  unresolvedBehaviors: string[];
  complete: boolean;
}

export interface AIMigrationTaskResult {
  status: "applied" | "incomplete" | "rejected" | "unavailable" | "failed";
  patch?: AIStructuredPatchOutput;
  rejectionReason?: string;
  usage?: AIUsageRecord;
}

export interface OptionalAIService {
  isConfiguredAndAvailable(config?: MigrationConfig["ai"]): Promise<boolean>;
  executeTask(
    task: AIMigrationTaskInput,
    config?: MigrationConfig["ai"]
  ): Promise<AIMigrationTaskResult>;
}
