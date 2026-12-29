/** What the runtime gives a product to show, where it is not one of the plugins' own types. */
import type { Id, Json, Time } from './basics.js';
import type { FileInfo } from './core.js';
import type { PluginType } from './manifest.js';
import type { Price } from './models.js';
import type { PluginState } from './plugin.js';
import type { Job, JobStatus, Step } from './framework.js';
import type { Action, Permission } from './safety.js';

export interface PluginForm {
  id: string;
  type: PluginType;
  name: string;
  description: string;
  state: PluginState;
  version: string;
  /** Added by the user. It did not come with the product. */
  added: boolean;
  problem?: string;
  settings?: {
    /** JSON Schema. A field marked `writeOnly` is a key or password. */
    schema: Json;
    values: { [name: string]: Json };
    /** Which keys and passwords are set. */
    secrets: { [name: string]: boolean };
  };
}

/** This month's AI costs, in US dollars. They are estimates. */
export interface Costs {
  /** When the month began. */
  since: string;
  total: number;
  /** Adds up to the total. An agent id of "" is for requests that no agent made. */
  agents: { agentId: Id; cost: number }[];
  /** Models used this month that have no price, so their cost is not counted. */
  uncounted: { pluginId: string; model: string }[];
  cap: number | null;
  /** What one task may spend before it stops to ask. */
  jobCap: number | null;
  /** Prices the user entered, by "pluginId/model". */
  prices: { [key: string]: Price };
}

/** A job on the list of an agent. */
export interface Task {
  job: Job;
  status: JobStatus;
  /** What was asked. */
  text: string;
  at: Time;
  /** How it ended, and what the agent said last. */
  outcome?: 'done' | 'stopped' | 'failed';
  result?: string;
  /** What was done so far, while the agent works on it. */
  trail?: Trail;
}

/** A folder on this computer that a person lets one agent use. */
export interface AgentFolder {
  id: Id;
  agentId: Id;
  path: string;
  /** With "ask", the person is asked before each change to a file. */
  access: 'read' | 'ask' | 'change';
  /**
   * Whether the agent may ask to run commands here. A command runs as the person themselves, so it
   * can reach more than this folder. Each one needs a yes, or a rule for exactly that command.
   */
  commands: boolean;
  /**
   * Whether the agent reads what is here word for word. Without it, a reader without tools reports
   * what the files say, because someone else may have put instructions in them.
   */
  trusted: boolean;
}

/** One thing an agent did on the way to its answer. */
export type TrailStep =
  | { type: 'thinking'; text: string }
  /** Something it said before it went on. */
  | { type: 'text'; text: string }
  | {
      type: 'tool';
      id: Id;
      action: string;
      /** What it was used on, in short, such as the words searched for. */
      about?: string;
      state: 'doing' | 'done' | 'failed';
      problem?: string;
      /** The file it wrote. */
      fileId?: Id;
    };

export interface Trail {
  steps: TrailStep[];
  /** Milliseconds of work before the answer began, without the time it waited for a person. */
  ms: number;
}

/** A file in a chat. One with a version was written by an agent. */
export type ChatFile = FileInfo & { version?: number; jobId?: Id };

/**
 * One line of a job's live events. "trail" comes first, with what was done before, and the answer
 * so far. "ended" is always the last.
 */
export type JobEvent =
  | Step
  | { type: 'trail'; trail: Trail; text: string }
  | { type: 'file'; file: ChatFile }
  | { type: 'ended'; status: JobStatus };

/** An MCP server or a tool pack, and the tools it offers. */
export interface ToolServer {
  id: string;
  name: string;
  description: string;
  /** True for an MCP server the owner added. Any other is a tool pack, added as a plugin. */
  added: boolean;
  /** Which kind of other gateway it is, if it is one. */
  otherGateway?: string;
  tools: { name: string; description: string; effect?: ToolEffect }[];
  problem?: string;
  /** For a server that needs an account. */
  signIn?: {
    /** With "ask", the server says itself where to sign in, and may not need it at all. */
    kind: 'oauth' | 'key' | 'ask';
    hasKey: boolean;
    connected: boolean;
    setupUrl?: string;
  };
}

/** A gateway that someone else makes, such as n8n, which the owner can add by its address. */
export interface OtherGatewayView {
  id: string;
  name: string;
  description: string;
  /** An address as the owner would type it. */
  example: string;
}

/**
 * What the owner says a tool of an added server does: only reads, makes small changes, sends or
 * runs things, or can delete for good or pay. Until they say, it counts as the last.
 */
export type ToolEffect = 'read' | 'change' | 'run' | 'erase';

/** A rule on the Permissions screen, with its plain words. */
export type RuleView = Permission & { text: string };

/** An action that waits for the person, and the rules they can keep, narrowest first. */
export interface Waiting {
  approvalId: Id;
  agentId?: Id;
  /** The chat it came up in. */
  chatId?: Id;
  action: Action;
  /** The names of what it is about, where the action has only ids, such as of a workflow. */
  names?: { kind: string; name: string }[];
  suggested: (Pick<Permission, 'agentId' | 'action' | 'only'> & { text: string })[];
}

/** A skill as read from a file or a link, before the person has added it. */
export interface SkillPreview {
  name: string;
  description: string;
  author?: string;
  text: string;
  files: { path: string; text?: string }[];
  warnings: string[];
  /** The text of SKILL.md and then of each file, with hidden characters made visible. */
  shown: string[];
  /** The skill of the same name that this would replace. */
  replaces?: { id: Id; shown: string };
}

/** A plugin as read from a file or a link, before the person has added it. */
export interface PluginPreview {
  /** Says which reading the person agreed to. */
  token: string;
  id: string;
  type: PluginType;
  name: string;
  description: string;
  author: string;
  version: string;
  /** Its permissions, as its package states them. */
  access: Json;
  replaces?: string;
  /** The version that is here now, when this is a newer one of the same plugin. */
  updates?: string;
  /** What could not move to it from the one in use. */
  left: string[];
  needsPassword: boolean;
}

/** Plugins that were switched off, and types with an earlier plugin to go back to. */
export interface PluginShelf {
  removed: { id: string; name: string; type: PluginType }[];
  back: { slot: PluginType; name: string }[];
  /** Installed and not in use, where only one can be on. */
  others: { id: string; name: string; type: PluginType }[];
}

/** What using another plugin in place of the present one would do. */
export interface PluginSwitch {
  name: string;
  replaces: string;
  /** What will not move over, and why. */
  left: string[];
  /** Jobs that are not finished. They are cancelled if the change is made now. */
  jobs: string[];
  needsPassword: boolean;
}

export interface BackupSettings {
  every: 'off' | 'day' | 'week';
  /** The folder they are saved in. */
  to: string;
  /** How many to keep. */
  keep: number;
}

export interface Backups extends BackupSettings {
  /** Newest first. */
  found: string[];
  last?: { at: string; problem?: string };
}

/** What was filled in, by the name of the field. */
export type AskedValues = Record<string, string | number | boolean | string[]>;

/** A question from a service in the middle of a call. The words are the service's, not ours. */
export interface Asked {
  id: Id;
  service: string;
  /** The call it is about. */
  tool: string;
  input: Json;
  message: string;
  /** JSON Schema of an object with what to fill in. With no properties, it is a yes or no. */
  fields: Json;
  agentId?: Id;
  /** The chat it came up in. */
  chatId?: Id;
  /** After this, the answer is no. */
  until: string;
}
