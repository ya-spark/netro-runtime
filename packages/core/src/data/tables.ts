import type {
  Activity,
  AgentFolder,
  Chat,
  FileInfo,
  Id,
  Job,
  Message,
  Project,
  Task,
  Time,
} from '@netro-runtime/contracts';
import type { Generated } from 'kysely';

/**
 * The tables as they are after the last migration. Every record has a workspace, even with one
 * user, so that others can be added without a rewrite. JSON is kept as text.
 */
export interface Tables {
  /** One AI request. */
  usage: {
    workspaceId: Id;
    agentId: Id | null;
    jobId: Id | null;
    pluginId: string;
    model: string;
    inputTokens: number;
    outputTokens: number;
    /** In US dollars, as worked out then. Null if no price was known. */
    cost: number | null;
    at: Time;
  };
  secrets: {
    workspaceId: Id;
    pluginId: string;
    name: string;
    /** Encrypted. */
    value: Uint8Array;
  };
  activity: {
    seq: Generated<number>;
    id: Id;
    workspaceId: Id;
    at: Time;
    byType: Activity['by']['type'];
    byId: string;
    pluginId: string | null;
    chatId: Id | null;
    jobId: Id | null;
    action: string;
    summary: string;
    result: Activity['result'];
    decidedBy: string;
  };
  /** Choices about the product itself. Those of a plugin are kept apart. */
  options: { workspaceId: Id; name: string; value: string };

  /** What plugins store, kept apart for each one. In these two, `pluginId` is its data set. */
  records: {
    workspaceId: Id;
    pluginId: string;
    collection: string;
    id: Id;
    value: string;
    /** All its text in small letters, for searching. */
    words: string;
  };
  /** Which form a plugin's records are in, so that an update knows what to change. */
  dataVersions: { workspaceId: Id; pluginId: string; version: number };
  settings: { workspaceId: Id; pluginId: string; value: string };
  files: FileInfo & { workspaceId: Id };
  chats: Chat & { workspaceId: Id };
  projects: Project & { workspaceId: Id; at: Time };
  /** Which project a chat belongs to. Most belong to none. */
  projectChats: { workspaceId: Id; chatId: Id; projectId: Id };
  messages: {
    seq: Generated<number>;
    id: Id;
    workspaceId: Id;
    chatId: Id;
    /** Adding with the same one again changes nothing. */
    key: string;
    from: Message['from'];
    text: string;
    words: string;
    files: string | null;
    jobId: Id | null;
    at: Time;
  };
  /** What each job did on the way to its answer. */
  trails: { workspaceId: Id; jobId: Id; chatId: Id; steps: string; ms: number };
  /** The files that agents wrote in chats. Each version is a file of its own. */
  chatFiles: {
    workspaceId: Id;
    fileId: Id;
    chatId: Id;
    jobId: Id;
    /** The tool call that wrote it, so that trying again does not write it twice. */
    callId: Id;
    name: string;
    version: number;
  };
  /** Folders on this computer that a person lets an agent use. */
  folders: {
    workspaceId: Id;
    id: Id;
    agentId: Id;
    /** The real path, with no links in it. */
    path: string;
    access: AgentFolder['access'];
    commands: number;
    trusted: number;
    at: Time;
  };
  /** Files as a job last read them, so that it never replaces what it has not seen. */
  folderReads: { workspaceId: Id; jobId: Id; path: string; hash: string; at: Time };
  /** What agents have been asked to do, so that it is carried on after a restart. */
  jobs: {
    workspaceId: Id;
    id: Id;
    agentId: Id;
    chatId: Id;
    messageId: Id;
    fromType: Job['from']['type'];
    fromId: Id;
    /** "paused" is one that "Pause everything" holds. "listed" waits for its agent to be free. */
    state: 'listed' | 'open' | 'paused' | 'ended';
    at: Time;
  };
  /** Where a job is on the list of its agent, and how it ended. */
  tasks: { workspaceId: Id; jobId: Id; place: number; outcome: Task['outcome'] | null };
  /** Which tools were used in a chat. Kept after the chat, for what was remembered from it. */
  origins: { workspaceId: Id; chatId: Id; pluginId: string };
  /** Every action that went to the permission gate, so that none is done twice. */
  calls: {
    workspaceId: Id;
    pluginId: string;
    callId: Id;
    action: string;
    agentId: Id | null;
    jobId: Id | null;
    state: 'waiting' | 'allowed' | 'denied' | 'running' | 'done' | 'failed';
    approvalId: Id | null;
    /** The person who allowed or denied it. */
    answeredBy: Id | null;
    result: string | null;
    at: Time;
  };

  /** What a person changed an action to before allowing it. */
  edits: { workspaceId: Id; approvalId: Id; details: string };

  /** Which plugin does each job, and those that did it before. */
  activations: {
    seq: Generated<number>;
    /** The type for one that is alone, such as "memory". Otherwise the first plugin's id. */
    slot: string;
    pluginId: string;
    /** Where its records and folder are. A replacement starts with a new one. */
    dataSet: string;
    state: 'active' | 'kept';
    /** 1 once it has started without a problem. */
    worked: number;
    /** Why the product chose it, if the owner did not. */
    note: string | null;
    at: Time;
  };
}
