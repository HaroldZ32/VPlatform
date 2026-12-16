// Monaco keeps a snapshot after every line. A persistent AVL tree shares all
// untouched subtrees, even for generated headers with sorted macro names.
// An undef shadows the previous value until the next define or undefineall.
type Tree = Macro | undefined;

class Macro {
  readonly height: number;
  constructor(
    readonly name: string,
    readonly defined: boolean,
    readonly left?: Macro,
    readonly right?: Macro,
  ) {
    this.height = 1 + Math.max(left?.height ?? 0, right?.height ?? 0);
  }

  withChildren(left: Tree, right: Tree): Macro {
    return new Macro(this.name, this.defined, left, right);
  }

  rotateLeft(): Macro {
    const pivot = this.right!;
    return pivot.withChildren(this.withChildren(this.left, pivot.left), pivot.right);
  }

  rotateRight(): Macro {
    const pivot = this.left!;
    return pivot.withChildren(pivot.left, this.withChildren(pivot.right, this.right));
  }
}

function update(node: Tree, name: string, defined: boolean): Macro {
  if (!node) return new Macro(name, defined);
  if (name === node.name) return new Macro(name, defined, node.left, node.right);
  let { left, right } = node;
  if (name < node.name) left = update(left, name, defined);
  else right = update(right, name, defined);
  const balance = (left?.height ?? 0) - (right?.height ?? 0);
  if (balance > 1 && left) {
    if (name > left.name) left = left.rotateLeft();
    return node.withChildren(left, right).rotateRight();
  }
  if (balance < -1 && right) {
    if (name < right.name) right = right.rotateRight();
    return node.withChildren(left, right).rotateLeft();
  }
  return node.withChildren(left, right);
}

export class HdlMacros {
  constructor(private readonly root?: Macro) {}

  has(name: string): boolean {
    let node = this.root;
    while (node) {
      if (name === node.name) return node.defined;
      node = name < node.name ? node.left : node.right;
    }
    return false;
  }

  set(name: string, defined: boolean): HdlMacros {
    return this.has(name) === defined ? this : new HdlMacros(update(this.root, name, defined));
  }
}
