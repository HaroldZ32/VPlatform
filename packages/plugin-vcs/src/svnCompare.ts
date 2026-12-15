import type { Context } from 'cordis';

interface Version {
  readonly title: string;
  readonly text: string;
}

interface SvnComparison {
  readonly title: string;
  readonly left: Version;
  readonly right: Version;
  readonly base?: Version;
  readonly path?: string;
  readonly workingText?: string;
}

export interface SvnComparisonResult {
  readonly files: string[];
  readonly comparison: SvnComparison | null;
}

export interface SvnComparisonQuery {
  readonly root: string;
  readonly file?: { repositoryPath?: string; copyFrom?: string };
  readonly from?: string;
  readonly to?: string;
  readonly path?: string;
}

export async function openSvnComparison(
  ctx: Context,
  query: SvnComparisonQuery,
  isCurrent: () => boolean,
  resolveWorking: () => Promise<void>,
): Promise<SvnComparisonResult> {
  const read = () => ctx.transport.request<SvnComparisonQuery, SvnComparisonResult>('host/vcs.svnCompare', query);
  const result = await read();
  if (!isCurrent()) throw new Error('The SVN comparison request is no longer current.');
  const original = result.comparison;
  if (!original) return result; // No changed files, or the user needs to pick a file.

  const onResolved = original.base && original.path ? async (savedText?: string) => {
    // The user may have updated the working copy again while reviewing. Do not
    // mark another conflict resolved or reuse the (now edited) working text.
    const fresh = (await read()).comparison;
    if (!fresh?.base || fresh.path !== original.path ||
        fresh.base.text !== original.base?.text || fresh.base.title !== original.base.title ||
        fresh.left.text !== original.left.text || fresh.left.title !== original.left.title ||
        fresh.right.text !== original.right.text) {
      throw new Error('SVN conflict changed. Reopen the merge before marking it resolved.');
    }
    if (savedText !== undefined && fresh.workingText !== savedText) {
      throw new Error('The saved file changed. Review the current contents before resolving.');
    }
    await resolveWorking();
  } : undefined;
  await ctx.command.executeCommand('editor.compare', { ...original, onResolved });
  return result;
}
