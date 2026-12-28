/** Shapes the server returns (src/vault/app.ts, server.ts). */

export type UserInfo = {
  id: string;
  name: string;
  role: "owner" | "member";
  created_at?: string;
  disabled_at?: string | null;
};

export type BotStatus = {
  id: string;
  name: string;
  color: string;
  /** The vault agent at the root, a folder's agent, or a single page's (ADR 0005). */
  kind: "vault" | "folder" | "page";
  /** The folder or page it looks after; "" for the vault agent. */
  path: string;
  /** Its front page: the folder's index, README or folder note, or the page itself. */
  front?: string;
  /** Inside a paused part of the layout, like an archive. */
  archived: boolean;
  paused: boolean;
  needs_review: boolean;
  /** working, waiting (for an approval in T3), idle or paused */
  state: string;
  activity?: string;
  /** Visible work and approvals, with the latest step last. */
  active_threads?: { thread_id: string; state: "working" | "waiting"; activity?: string }[];
  unread: number;
  open_asks?: number;
  ask_question?: string;
  conversations: number;
  last_error?: string;
  next_run?: { at: string; label: string; tz?: string };
  /** The title of its most recent conversation. */
  last_line?: string;
  /** When it last did something, ISO time. */
  last_active?: string;
  space?: { root: string; entry: string; ok?: boolean; problems?: number; stale?: number; status?: string; built_at?: string; latest_version?: number };
  model: { provider?: string; model?: string; thinking?: string };
};

export type Trigger =
  | { id: string; kind: "schedule"; every: "minutes" | "hours" | "day" | "weekday" | "week"; n?: number; at?: string; day?: string; heartbeat?: boolean; fresh_thread?: boolean; prompt: string; enabled?: boolean }
  | { id: string; kind: "file_change"; path: string; prompt: string; enabled?: boolean };

export type BotDef = {
  id: string;
  name: string;
  color?: string;
  instructions?: string;
  model?: { provider?: string; model?: string; thinking?: string };
  write_scope?: "folder" | "folder+resources" | "vault";
  paused?: boolean;
  needs_review?: boolean;
  archived_from?: string | null;
  path?: string;
  triggers?: Trigger[];
};

export type BotDetail = BotStatus & {
  def: BotDef;
  write_scope: string;
  writable: string[];
  schedule?: { tz: string; next: { trigger_id: string; at: string }[] };
  /** Only active owners can make conditional updates and confirm a definition (#5). */
  version?: string;
};

export type Layout = {
  preset?: "para" | "folders" | "wiki" | "custom";
  agents: string[];
  exclude: string[];
  paused: string[];
  inbox?: string;
  archive?: string;
  readonly: string[];
  sources: string[];
  hidden: string[];
  rules: string[];
};

export type TreeNode = {
  name: string;
  path: string;
  type: "dir" | "file";
  kind?: "page" | "image" | "svg" | "pdf" | "audio" | "video" | "text" | "app" | "other";
  size?: number;
  mtime?: number;
  root?: "inbox" | "projects" | "areas" | "resources" | "archive";
  children?: TreeNode[];
};

export type Hunk = { aStart: number; aEnd: number; bStart: number; bEnd: number };

export type PageData = {
  path: string;
  kind: TreeNode["kind"];
  hash: string | null;
  author: string;
  author_name: string;
  updated_at: string;
  owner: string;
  /** Latest history version number when this page has recorded versions (ADR 0021). */
  version?: number;
  /** Immediately preceding retained text when the latest hash matches this read. */
  compare?: { base_n: number; single: boolean };
  /** Version number that was current right before a restore (`POST /api/file/restore`). */
  previous_version?: number;
  /** Generated content the layout marks read-only. */
  readonly?: boolean;
  /** Permanent source material agents read and cite, and never change. */
  source?: boolean;
  content?: string;
  /** How the page differs from what you last saw; absent when you have seen it as it is. */
  change?: {
    created: boolean;
    author: string;
    author_name: string;
    at: string;
    hunks: Hunk[];
    outside_scope: boolean;
    /** History version number matching the text these marks compare against, when kept. */
    base_n?: number;
  };
};

export type PageVersion = {
  n: number;
  author: string;
  author_name: string;
  at: string;
  size: number;
  current: boolean;
  after_delete_at?: string;
};

export type PageVersionsResponse = {
  versions: PageVersion[];
  deleted?: boolean;
  deleted_at?: string;
  deleted_by?: string;
  deleted_by_name?: string;
  can_restore?: boolean;
};

export type PageVersionDetail = {
  path: string;
  n: number;
  author: string;
  author_name: string;
  at: string;
  size: number;
  content: string;
  current_content: string | null;
  deleted: boolean;
};

export type ChatAttachment = {
  id: string;
  name: string;
  mime: string;
  size?: number;
  url?: string;
};

export type DeletedPageSummary = {
  path: string;
  deleted_at: string;
  deleted_by: string;
  deleted_by_name: string;
  size: number;
  versions: number;
  last_n: number;
  readonly?: boolean;
};

export type DeletedPageInfo = {
  path: string;
  deleted_at: string;
  deleted_by: string;
  deleted_by_name: string;
  can_restore: boolean;
  versions: PageVersion[];
};

export type SearchHit = {
  line: number;
  excerpt: string;
};

export type SearchResult = {
  path: string;
  kind: TreeNode["kind"];
  match: "name" | "text";
  line?: number;
  excerpt?: string;
  hits?: SearchHit[];
  total_hits?: number;
};

export type SpaceCard = { id: string; title: string; from: string[] };

export type SpaceProblem = {
  code: "no-entry" | "no-kit" | "no-status" | "no-cards" | "card-id" | "no-from" | "from-missing" | "from-unread";
  text: string;
  card?: string;
};

export type CheckedSpaceCard = {
  id: string;
  title: string;
  from: string[];
  stale: boolean;
};

export type SpaceCheck = {
  ok: boolean;
  problems: SpaceProblem[];
  cards: CheckedSpaceCard[];
  status?: string;
  built_at?: string;
};

export type SpaceReport = {
  space: NonNullable<BotStatus["space"]>;
  check: SpaceCheck;
};

export type SpaceVersion = {
  n: number;
  at: string;
  author: string;
  ok: boolean;
};

export type SourceRow = {
  path: string;
  title: string;
  kind: TreeNode["kind"];
  updated_at: string;
  inside: boolean;
  cited_by: { path: string; title: string; heading?: string }[];
};

export type TrailNote = {
  path: string;
  title: string;
  heading?: string;
  found: boolean;
  updated_at?: string;
  line?: number;
  sources: SourceRow[];
};

/** An app opened for this device (ADR 0006): where its frame loads, and what it asks for. */
export type AppOpen = {
  url: string;
  owner: string;
  app: {
    name: string;
    root: string;
    entry: string;
    manifest: boolean;
    description?: string;
    reads: string[];
    /** Origins it may reach now. */
    network: string[];
    /** Origins it asks for that the owner has not allowed. */
    asks: string[];
    /** Its server (ADR 0007): whether it is allowed or asked for, and its state. */
    server?: AppServerInfo;
  };
};

export type AppServerInfo = {
  file: string;
  allowed: boolean;
  asks: boolean;
  state: "stopped" | "starting" | "running" | "crashed" | "unavailable";
  message?: string;
};

export type Quote = { exact: string; prefix?: string; suffix?: string };
export type Target = { lines?: [number, number]; quote?: Quote; label?: string; card?: string };
export type SpaceInfo = { path: string; cards: SpaceCard[]; status: string; pinStates?: boolean; spaceTools?: boolean; kitless?: boolean };

export type Note = {
  annotation_id: string;
  client_key: string;
  path: string;
  doc_blob?: string | null;
  tool: "select" | "pen" | "arrow";
  anchor?: Target & { to?: Target; page?: number; region?: [number, number, number, number] };
  ink?: { paths: string[]; frame: { width: number; height: number; tip?: [number, number] } } | null;
  instruction?: string;
  attachment_id?: string | null;
  status: "draft" | "sent" | "working" | "applied" | "answered" | "declined" | "done" | "unresolved" | "failed";
  reason?: string | null;
  thread_id?: string | null;
  bot_id?: string | null;
  sent_at?: string | null;
  created_at: string;
  updated_at?: string;
  user_id?: string;
  author_name?: string;
};

export type ThreadView = {
  id: string;
  bot_id: string;
  title: string;
  origin: "chat" | "notes" | "trigger" | "mention" | "handoff" | "manual" | "setup" | "brief";
  state: "working" | "idle" | "failed" | "waiting";
  activity?: string;
  error?: string;
  created_at: string;
  updated_at: string;
  last_run_at?: string;
  unread: boolean;
  archived: boolean;
  trigger_id?: string;
  from_thread?: string;
  model?: { provider: string; model: string; thinking?: string };
  ask?: { message_id?: string; question: string; answers: string[]; why?: string; caution?: string; source_count?: number };
};

export type LiveStep = {
  id: string;
  summary: string;
  status: "running" | "done" | "failed";
  kind?: string;
};

export type LiveWork = {
  startedAt: string;
  steps: LiveStep[];
  thinking?: string;
  text?: string;
};

type BotActivityEvent = { bot_id: string; thread_id: string; activity: string | null };
export type BotStreamEvent = { bot_id: string; thread_id: string; live: LiveWork | null };
type ThreadStateEvent = { bot_id: string; thread_id: string; state: ThreadView["state"]; archived?: boolean };
export type LiveThreadUpdate = BotActivityEvent | ThreadStateEvent;

export type TodayAsk = {
  why?: string;
  caution?: string;
  source_count?: number;
  bot_id: string;
  bot: string;
  thread_id: string;
  message_id?: string;
  question: string;
  answers: string[];
  at: string;
};

export type RunUsageStatus = "reported" | "partial" | "unavailable";
export type BucketUsageStatus = RunUsageStatus | "none";

export type RunMessageSummary = {
  run_id: string;
  status: string;
  duration_ms: number | null;
  tokens: number | null;
  usage_status: RunUsageStatus;
  steps: number;
  error_message?: string;
};

export type RunRecord = {
  run_id: string;
  thread_id: string;
  thread_title?: string;
  bot_id: string;
  origin: string;
  provider: string | null;
  model: string | null;
  status: string;
  error_class: string | null;
  error_message: string | null;
  requested_at: string | null;
  started_at: string | null;
  completed_at: string | null;
  duration_ms: number | null;
  input_tokens: number | null;
  output_tokens: number | null;
  cached_input_tokens: number | null;
  cache_creation_tokens: number | null;
  reasoning_tokens: number | null;
  total_tokens: number | null;
  usage_status: RunUsageStatus;
  steps: number;
};

export type RunStep = {
  run_id: string;
  item_id: string;
  seq: number;
  kind: string;
  tool_name: string | null;
  target_path: string | null;
  in_vault?: boolean | null;
  summary: string | null;
  status: string | null;
  exit_code: number | null;
  additions: number | null;
  deletions: number | null;
  started_at: string | null;
  completed_at: string | null;
};

export type RunDetailResponse = {
  run: RunRecord;
  steps: RunStep[];
  steps_pruned?: boolean;
};

export type UsageBucket = {
  runs: number;
  duration_ms: number;
  tokens: number | null;
  usage_status: BucketUsageStatus;
  input_tokens: number;
  output_tokens: number;
  cached_input_tokens: number;
  cache_creation_tokens: number;
  reasoning_tokens: number;
};

export type DayUsage = {
  date: string;
  runs: number;
  duration_ms: number;
  tokens: number | null;
  usage_status: BucketUsageStatus;
};

export type BotUsageReport = {
  bot_id: string;
  tz: string;
  today: UsageBucket;
  last_7_days: UsageBucket;
  this_month: UsageBucket;
  days: DayUsage[];
};

export type AgentUsageRow = {
  bot_id: string;
  name: string;
  runs: number;
  duration_ms: number;
  tokens: number | null;
  usage_status: BucketUsageStatus;
};

export type VaultUsageReport = {
  tz: string;
  month: string;
  total: UsageBucket;
  agents: AgentUsageRow[];
};

export type MessageHandoff = {
  bot_id: string;
  bot: string;
  thread_id: string;
  summary: string;
};

export type Message = {
  id: string;
  role: "owner" | "bot" | "trigger" | "system";
  text: string;
  at: string;
  streaming: boolean;
  plain?: true;
  notes?: { path: string; count: number };
  context?: string;
  pending?: boolean;
  author_id?: string;
  author_name?: string;
  attachments?: ChatAttachment[];
  run_id?: string;
  run?: RunMessageSummary;
  handoffs?: MessageHandoff[];
};

export type MorningBrief = { day: string; at: string; bot_id: string; thread_id: string; lines: string[] };
export type BriefSettings = { enabled: boolean; at: string };
export type BriefStatus = {
  paused: boolean; attempted: boolean; ready: boolean;
  detail?: "working" | "waiting" | "failed" | "empty" | "unreadable" | "spent";
  conversation?: { bot_id: string; thread_id: string };
};
export type BriefStart = "started" | "off" | "paused" | "already" | "busy" | "empty" | "not_due" | "failed";

export type Conversation = { thread: ThreadView; messages: Message[]; notes: Note[]; live?: LiveWork | null };

export type Mentioned = { bot_id: string; name: string; thread_id: string };

export type ModelChoice = { provider: "claude" | "codex" | "antigravity"; model: string; label: string; isDefault: boolean; efforts: { id: string; label: string }[] };

export type TaskList = { tasks: TaskView[]; total: number; truncated: boolean; task_file_limit?: number };

export type TaskView = {
  path: string;
  line: number;
  title: string;
  done: boolean;
  todo?: string;
  priority?: string;
  tags?: string[];
  deadline?: string;
  scheduled?: string;
  repeater?: string;
  level?: number;
  /** For a checkbox, the closed keyword on its closest enclosing Org task, if any. */
  closed_heading?: string;
  /** Open choices in an explicitly configured Org workflow. */
  open_keywords?: string[];
  /** Page version and duplicate-title warning from the same task parse. */
  source_hash?: string;
  duplicate_title?: true;
  /** Key/value pairs from an Org heading's :PROPERTIES: drawer. */
  properties?: Record<string, string>;
  date?: string;
  bot_id: string;
  bot: string;
};

export type StateResponse = {
  home_pins?: string[];
  /** Optional first Home snapshot. Bot statuses are shared with the top-level list. */
  today?: Record<string, unknown>;
  vault: { id: string; name: string; owner: string; tz: string; connections?: boolean };
  user?: UserInfo;
  users?: UserInfo[];
  layout: Layout | null;
  settings: {
    default_model: { provider?: string; model?: string; thinking?: string };
    origin: string | null;
    t3_origin: string | null;
    brief?: BriefSettings;
    brief_status?: BriefStatus;
  };
  engine: { kind: string; providers: { provider: string; ready: boolean; message?: string }[] };
  t3?: { available: boolean };
  demo: boolean;
  bots: BotStatus[];
  epoch: string;
  seq: number;
  device: string;
};

export type T3Links = {
  pair_url: string;
  url: string;
  thread_url?: string;
};

export type PushQuietHours = {
  from: string;
  to: string;
  tz: string;
};

export type PushPrefs = {
  asks: boolean;
  waiting: boolean;
  replies: boolean;
  failures: boolean;
  brief?: boolean;
  quiet: PushQuietHours | null;
};

export type PushStatus = {
  available: boolean;
  reason?: "no_https_origin";
  public_key?: string;
  subscribed: boolean;
  last_error?: string;
  prefs: PushPrefs;
};

export type Route =
  | { view: "today" }
  | ({ view: "tasks"; bot?: string } & import("../src/vault/agenda.ts").AgendaRange)
  | { view: "needs"; updates?: boolean }
  | { view: "page"; path: string }
  | { view: "sources"; bot: string }
  | { view: "settings" }
  | { view: "bot"; id: string; trigger?: string };
