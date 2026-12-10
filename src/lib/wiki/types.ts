export type WikiKind = 'karpathy' | 'okf';

export interface WikiFrontMatter {
  title?: string;
  type?: string;
  area?: string;
  tags: string[];
  updated?: string;
  sources: string[];
  description?: string;
}

export interface WikiPage {
  /** Path relative to the wiki root, POSIX separators. */
  path: string;
  /** Front matter title, else the first `# ` heading, else the file name without `.md`. */
  title: string;
  frontMatter: WikiFrontMatter;
}

export interface WikiLink {
  /** Page (or index.md / the reading path file) that holds the link; root-relative. */
  from: string;
  /** Resolved root-relative target path, without fragment. */
  to: string;
  /** 1-based line of the link in `from`. */
  line: number;
}

export interface WikiTocEntry {
  number: number;
  title: string;
  path: string;
  description: string;
  line: number;
}

export interface WikiTocPart {
  title: string;
  intro: string;
  entries: WikiTocEntry[];
}

export interface WikiToc {
  path: string;
  parts: WikiTocPart[];
}

export interface WikiScan {
  kind: WikiKind;
  /** Always 'index.md'. */
  home: string;
  pages: WikiPage[];
  /** Links between files of the wiki, with navigation footers ignored. */
  links: WikiLink[];
  toc: WikiToc | null;
}

export interface WikiRootRef {
  basePath: string;
  kind: WikiKind;
}
