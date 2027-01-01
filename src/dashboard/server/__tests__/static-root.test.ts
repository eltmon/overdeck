import { describe, expect, it } from 'vitest';

import { staticRootOf } from '../static-root.js';

describe('staticRootOf', () => {
  it('gives a Windows path without a doubled drive for the bundled server', () => {
    expect(staticRootOf('file:///D:/a/_temp/subject/node_modules/@overdeck/core/dist/dashboard/server.js', true))
      .toBe('D:\\a\\_temp\\subject\\node_modules\\@overdeck\\core\\dist\\dashboard\\public');
  });

  it('decodes percent-encoded characters on Windows', () => {
    expect(staticRootOf('file:///C:/Users/J%C3%B6rg%20Test/core/dist/dashboard/server.js', true))
      .toBe('C:\\Users\\Jörg Test\\core\\dist\\dashboard\\public');
  });

  it('uses dist/dashboard/public of the project in a source run', () => {
    expect(staticRootOf('file:///D:/src/overdeck/src/dashboard/server/server.ts', true))
      .toBe('D:\\src\\overdeck\\dist\\dashboard\\public');
  });

  it('decodes a folder with a space outside Windows', () => {
    expect(staticRootOf('file:///home/a%20b/core/dist/dashboard/server.js', false))
      .toBe('/home/a b/core/dist/dashboard/public');
  });

  it('refuses a module URL that is not a file', () => {
    expect(() => staticRootOf('data:text/javascript,0', false)).toThrow();
  });
});
