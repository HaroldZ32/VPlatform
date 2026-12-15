/**
 * Engine-neutral file extension -> LSP languageId detection and file:// URI helpers.
 */

const EXT_TO_LANG = new Map<string, string>([
  ['.sv', 'systemverilog'],
  ['.svh', 'systemverilog'],
  ['.svi', 'systemverilog'],
  ['.v', 'verilog'],
  ['.vh', 'verilog'],
  ['.vl', 'verilog'],
  ['.vhd', 'vhdl'],
  ['.vhdl', 'vhdl'],
  ['.scala', 'scala'],
  ['.sc', 'scala'],
  ['.mill', 'scala'],
  ['.py', 'python'],
  ['.pyi', 'python'],
  ['.f', 'filelist'],
  ['.fl', 'filelist'],
  ['.flist', 'filelist'],
  ['.sdc', 'tcl'],
  ['.sgdc', 'tcl'],
  ['.upf', 'tcl'],
  ['.tcl', 'tcl'],
  ['.toml', 'toml'],
  ['.json', 'json'],
  ['.md', 'markdown'],
  ['.yaml', 'yaml'],
  ['.yml', 'yaml'],
  ['.sh', 'shellscript'],
]);

export function detectLanguageId(filePathOrUri: string): string {
  const clean = fileUriToPath(filePathOrUri);
  const dot = clean.lastIndexOf('.');
  if (dot === -1) return 'plaintext';
  const ext = clean.slice(dot).toLowerCase();
  return EXT_TO_LANG.get(ext) ?? 'plaintext';
}

export function pathToFileUri(filePathOrUri: string): string {
  if (filePathOrUri.startsWith('file://')) {
    return filePathOrUri;
  }
  return `file://${filePathOrUri}`;
}

export function fileUriToPath(uriOrPath: string): string {
  if (uriOrPath.startsWith('file://')) {
    return uriOrPath.slice('file://'.length);
  }
  return uriOrPath;
}

export function normalizeUri(uriOrPath: string): string {
  return pathToFileUri(fileUriToPath(uriOrPath));
}
