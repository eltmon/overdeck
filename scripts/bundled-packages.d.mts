export declare const BUILT_IN: RegExp;
export declare const CLI_ENTRIES: Record<string, string>;
export declare const SERVER_ENTRIES: Record<string, string>;
export declare const LICENSES: string;
export interface BundledPackage {
  name: string;
  version: string;
  folder: string;
  files: string[];
}
export declare function bundledPackages(dist: string): BundledPackage[];
export declare function wrongCopies(dist: string): string[];
export declare function writeLicenses(root: string, dist: string): number;
