export type VcsBackend = 'none' | 'git' | 'svn';
export type VcsChangeKind = 'added' | 'modified' | 'deleted' | 'renamed' | 'conflict' | 'unknown';
export type VcsRefKind = 'branch' | 'tag' | 'remote_branch';

export interface VcsChange {
  readonly path: string;
  readonly kind: VcsChangeKind;
  readonly staged: boolean;
  readonly raw_status?: string | null;
  readonly untracked?: boolean;
  readonly is_directory?: boolean;
  readonly out_of_date?: boolean;
  readonly changelist?: string;
}

export interface VcsStatusResponse {
  readonly backend: VcsBackend;
  readonly working_tree: string | null;
  readonly branch: string | null;
  readonly changes: VcsChange[];
  readonly note: string | null;
}

export interface VcsRefEntry {
  readonly name: string;
  readonly kind: VcsRefKind;
  readonly current: boolean;
  readonly oid: string;
}

export interface VcsRemoteEntry {
  readonly name: string;
  readonly url: string;
}

export interface VcsStashEntry {
  readonly index: number;
  readonly reference: string;
  readonly message: string;
}

export interface VcsInfoResponse {
  readonly backend: VcsBackend;
  readonly working_tree: string | null;
  readonly branch: string | null;
  readonly upstream: string | null;
  readonly revision: string | null;
  readonly project_revision?: string | null;
  readonly revision_range?: string | null;
  readonly url: string | null;
  readonly repo_root: string | null;
  readonly last_author: string | null;
  readonly last_changed_rev: string | null;
  readonly operation: string | null;
  readonly refs: VcsRefEntry[];
  readonly remotes: VcsRemoteEntry[];
  readonly stashes: VcsStashEntry[];
  readonly note: string | null;
}

export interface VcsDiffResponse {
  readonly backend: VcsBackend;
  readonly path: string;
  readonly patch: string;
  readonly note: string | null;
}

export interface VcsCommitEntry {
  readonly hash: string;
  readonly short_hash: string;
  readonly author: string;
  readonly email: string;
  readonly time: number;
  readonly subject: string;
}

export interface VcsLogResponse {
  readonly working_tree?: string;
  readonly path?: string;
  readonly backend: VcsBackend;
  readonly commits: VcsCommitEntry[];
  readonly offset: number;
  readonly has_more: boolean;
  readonly note: string | null;
}

export interface VcsCommitDetailResponse {
  readonly backend: VcsBackend;
  readonly revision: string;
  readonly author: string;
  readonly email: string;
  readonly time: number;
  readonly message: string;
  readonly changed_paths: string[];
  readonly copy_sources?: Record<string, readonly [string, string]>;
  readonly patch: string;
  readonly note: string | null;
}

export interface VcsBlameLine {
  readonly line: number;
  readonly hash: string;
  readonly short_hash: string;
  readonly author: string;
  readonly time: number;
  readonly text: string;
}

export interface VcsBlameResponse {
  readonly backend: VcsBackend;
  readonly path: string;
  readonly lines: VcsBlameLine[];
  readonly truncated: boolean;
  readonly note: string | null;
}

export interface VcsWriteParams {
  readonly root?: string;
  readonly op: string;
  readonly paths?: string[];
  readonly message?: string;
  readonly author?: string;
  readonly amend?: boolean;
  readonly name?: string;
  readonly target?: string;
  readonly mode?: string;
  readonly set_upstream?: boolean;
  readonly confirmed?: boolean;
  readonly credential_user?: string;
  readonly credential_password?: string;
}

export interface VcsWriteResponse {
  readonly requires_confirmation: boolean;
  readonly op?: string;
  readonly prompt?: string;
  readonly outcome?: {
    readonly backend: VcsBackend;
    readonly op: string;
    readonly success: boolean;
    readonly stdout: string;
    readonly stderr: string;
  };
}

export interface VcsPluginConfig {
  readonly openPanelOnStart?: boolean;
}

export type VcsActionId =
  | 'refresh'
  | 'stage'
  | 'unstage'
  | 'discard'
  | 'commit'
  | 'remove'
  | 'fetch'
  | 'pull'
  | 'push'
  | 'branch'
  | 'tag'
  | 'remote'
  | 'workspace'
  | 'continue'
  | 'abort'
  | 'cleanup'
  | 'resolve'
  | 'checkRemote';

export interface VcsActionCapability {
  readonly label: string;
  readonly supported: boolean;
  readonly tooltip: string;
}

/**
 * Per-backend capability matrix aligned with old VEdit `vcs_capabilities.cpp`,
 * ensuring unsupported operations stay visible (disabled) with honest backend explanations.
 */
export function getVcsActionCapability(
  backend: VcsBackend,
  action: VcsActionId,
): VcsActionCapability {
  if (backend === 'none') {
    const labelMap: Record<VcsActionId, string> = {
      refresh: 'Refresh',
      stage: 'Stage',
      unstage: 'Unstage',
      discard: 'Discard…',
      commit: 'Commit…',
      remove: 'Remove…',
      fetch: 'Fetch',
      pull: 'Pull',
      push: 'Push',
      branch: 'Branch…',
      tag: 'Tag…',
      remote: 'Remote…',
      workspace: 'Workspace…',
      continue: 'Continue',
      abort: 'Abort',
      cleanup: 'Cleanup',
      resolve: 'Resolve…',
      checkRemote: 'Check Server',
    };
    return {
      label: labelMap[action],
      supported: action === 'refresh',
      tooltip:
        action === 'refresh'
          ? 'Re-detect Git or Subversion working tree'
          : 'Open a Git or Subversion working tree first',
    };
  }

  if (backend === 'svn') {
    switch (action) {
      case 'refresh':
        return { label: 'Refresh', supported: true, tooltip: 'Refresh Subversion working copy status & info' };
      case 'stage':
        return { label: 'Add', supported: true, tooltip: 'Schedule unversioned file for addition (svn add)' };
      case 'unstage':
        return { label: 'Unstage', supported: false, tooltip: 'Subversion has no staging index — use Revert to undo svn add' };
      case 'discard':
        return { label: 'Revert…', supported: true, tooltip: 'Discard local modifications permanently (svn revert)' };
      case 'commit':
        return { label: 'Commit…', supported: true, tooltip: 'Commit working copy changes to Subversion repository' };
      case 'remove':
        return { label: 'Remove…', supported: true, tooltip: 'Schedule selected versioned file for deletion (svn remove)' };
      case 'fetch':
        return { label: 'Fetch', supported: false, tooltip: 'Subversion is centralized — use Check Server (-u) or Update instead' };
      case 'pull':
        return { label: 'Update', supported: true, tooltip: 'Bring changes from the Subversion repository into the working copy (svn update)' };
      case 'push':
        return { label: 'Push', supported: false, tooltip: 'Subversion commits directly to the server via Commit' };
      case 'branch':
        return { label: 'Branch…', supported: false, tooltip: 'Local Git branches are not used in Subversion' };
      case 'tag':
        return { label: 'Tag…', supported: false, tooltip: 'Local Git tags are not used in Subversion' };
      case 'remote':
        return { label: 'Remote…', supported: false, tooltip: 'Subversion working copies bind to a single repository URL' };
      case 'workspace':
        return { label: 'Workspace…', supported: false, tooltip: 'Stashes and worktrees are Git-only features' };
      case 'continue':
        return { label: 'Continue', supported: false, tooltip: 'Subversion resolves conflicts per file via Resolve…' };
      case 'abort':
        return { label: 'Abort', supported: false, tooltip: 'Use Revert… or Cleanup in Subversion' };
      case 'cleanup':
        return { label: 'Cleanup', supported: true, tooltip: 'Recover locks and clean up the Subversion working copy (svn cleanup)' };
      case 'resolve':
        return { label: 'Resolve…', supported: true, tooltip: 'Mark conflicted file resolved (svn resolve --accept=...)' };
      case 'checkRemote':
        return { label: 'Check Server', supported: true, tooltip: 'Query incoming repository updates (svn status -u)' };
    }
  }

  // Git backend
  switch (action) {
    case 'refresh':
      return { label: 'Refresh', supported: true, tooltip: 'Refresh Git status, refs, and remotes' };
    case 'stage':
      return { label: 'Stage', supported: true, tooltip: 'Stage selected file into the Git index (git add)' };
    case 'unstage':
      return { label: 'Unstage', supported: true, tooltip: 'Remove selected file from the Git index (git reset HEAD)' };
    case 'discard':
      return { label: 'Discard…', supported: true, tooltip: 'Discard unstaged local modifications permanently (git checkout --)' };
    case 'commit':
      return { label: 'Commit…', supported: true, tooltip: 'Create a Git commit (supports optional author & --amend)' };
    case 'remove':
      return { label: 'Remove…', supported: false, tooltip: 'Git stages file deletions automatically via Stage' };
    case 'fetch':
      return { label: 'Fetch', supported: true, tooltip: 'Download objects and refs from remote (git fetch)' };
    case 'pull':
      return { label: 'Pull', supported: true, tooltip: 'Fast-forward pull from upstream (git pull --ff-only)' };
    case 'push':
      return { label: 'Push', supported: true, tooltip: 'Push current branch to remote (git push)' };
    case 'branch':
      return { label: 'Branch…', supported: true, tooltip: 'Create or switch Git branches' };
    case 'tag':
      return { label: 'Tag…', supported: true, tooltip: 'Create a Git tag' };
    case 'remote':
      return { label: 'Remote…', supported: true, tooltip: 'Add or update a Git remote URL' };
    case 'workspace':
      return { label: 'Workspace…', supported: true, tooltip: 'Manage Git stashes (Save / Pop / Apply / Drop)' };
    case 'continue':
      return { label: 'Continue', supported: true, tooltip: 'Continue in-progress Git merge/rebase/cherry-pick/revert' };
    case 'abort':
      return { label: 'Abort', supported: true, tooltip: 'Abort in-progress Git merge/rebase/cherry-pick/revert' };
    case 'cleanup':
      return { label: 'Cleanup', supported: false, tooltip: 'Cleanup is a Subversion working-copy operation' };
    case 'resolve':
      return { label: 'Resolve…', supported: false, tooltip: 'In Git, edit conflicted files, Stage them, and click Continue' };
    case 'checkRemote':
      return { label: 'Check Server', supported: false, tooltip: 'Use Fetch in Git to inspect remote updates' };
  }
}

export function getCapabilitySummaryLine(backend: VcsBackend): string {
  if (backend === 'svn') {
    return 'Subversion: Add, Commit, Revert, Remove, Update, Cleanup, Resolve, History and Blame are available. Staging, Fetch, Push, Branches, Tags, Remotes and Stashes are Git-only — hover a disabled button for details.';
  }
  if (backend === 'git') {
    return 'Git: Staging, Commits (with Amend), Fetch, Pull, Push, Branches, Tags, Remotes, Stashes, Conflict Continue/Abort, History and Blame are available.';
  }
  return 'Open a directory under Git or Subversion to enable Source Control actions.';
}
