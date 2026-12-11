// Ported from Orca (MIT, Copyright (c) 2026 Lovecast Inc.)
// upstream: src/main/browser-passwords/browser-password-csv-import.test.ts @ 4fca6c96e54d443511c4e71eb85c4fb7f1fe2ff7
//
// PAN-6046: Orca's cases, plus each supported export header and the four error codes.
import { describe, expect, it } from 'vitest';
import { BROWSER_PASSWORD_CSV_MAX_ROWS, parseBrowserPasswordCsv } from '../csv-import.js';

describe('parseBrowserPasswordCsv RFC 4180', () => {
  it('handles BOM, quotes, escaped quotes, embedded newlines and no trailing newline', () => {
    const result = parseBrowserPasswordCsv(
      '\uFEFFurl,username,password,note\n"https://example.com/login","al,ice","p""a\r\nss","line1\nline2"',
    );
    expect(result.rows).toEqual([
      {
        url: 'https://example.com/login',
        username: 'al,ice',
        password: 'p"a\r\nss',
        note: 'line1\nline2',
        name: '',
      },
    ]);
  });

  it('drops spaces and tabs after a closing quote', () => {
    const result = parseBrowserPasswordCsv(
      '"url" ,username,"password"\t\n"https://a.test" ,bob,"pw" \r\nhttps://b.test,carol,"x"  ',
    );
    expect(result.rows.map(({ url, username, password }) => [url, username, password])).toEqual([
      ['https://a.test', 'bob', 'pw'],
      ['https://b.test', 'carol', 'x'],
    ]);
  });

  it.each([
    [
      'never closed',
      'url,username,password\nhttps://first.test,alice,complete\nhttps://second.test,bob,"secret\nhttps://third.test,carol,other',
    ],
    ['truncated at end of file', 'url,username,password\nhttps://second.test,bob,"secr'],
    [
      'closed by a later quoted field',
      'url,username,password\nhttps://second.test,bob,"secret\nhttps://third.test,carol,"other"',
    ],
    [
      'closed by a later fully quoted row',
      '"url","username","password"\n"https://second.test","bob","secret\n"https://third.test","carol","other"\n',
    ],
    [
      'multi-line and followed by text',
      'url,username,password\nhttps://a.test,bob,"pw\nmore"x\nhttps://b.test,carol,ok',
    ],
  ])('rejects the whole file when a quoted field is %s', (_case, csv) => {
    expect(parseBrowserPasswordCsv(csv)).toEqual({ rows: [], invalid: 0, error: 'malformed-csv' });
  });

  it('counts a one-line field with text after its closing quote as unreadable', () => {
    const result = parseBrowserPasswordCsv(
      'url,username,password\nhttps://a.test,alice,"pw"x\nhttps://b.test,bob,"pw" x,"note\nline"\r\nhttps://c.test,carol,ok',
    );
    expect(result.rows.map(({ url, username, password }) => [url, username, password])).toEqual([
      ['https://c.test', 'carol', 'ok'],
    ]);
    expect(result.invalid).toBe(2);
    expect(result.error).toBeUndefined();
  });
});

describe('parseBrowserPasswordCsv login name', () => {
  it('uses the Proton Pass email only in rows without a username', () => {
    const result = parseBrowserPasswordCsv(
      'type,name,url,autofillUrls,email,username,password,note,totp,createTime,modifyTime,vault\nlogin,A,https://a.test/,,alice@p.test,,pw1,,,1,1,Personal\nlogin,B,https://a.test/,,bob@p.test,,pw2,,,1,1,Personal\nlogin,C,https://a.test/,,carol@p.test,carol,pw3,,,1,1,Personal\nlogin,D,https://a.test/,,,dave,pw4,,,1,1,Personal',
    );
    expect(result.rows.map(({ username, password }) => [username, password])).toEqual([
      ['alice@p.test', 'pw1'],
      ['bob@p.test', 'pw2'],
      ['carol', 'pw3'],
      ['dave', 'pw4'],
    ]);
  });
});

// PAN-6046 (PRD AC-14): the header of each supported export, and the four error codes.
describe('parseBrowserPasswordCsv exports', () => {
  const HEADERS: Record<string, string> = {
    chrome: 'name,url,username,password,note',
    edge: 'name,url,username,password,note',
    firefox:
      '"url","username","password","httpRealm","formActionOrigin","guid","timeCreated","timeLastUsed","timePasswordChanged"',
    safari: 'Title,URL,Username,Password,Notes,OTPAuth',
    onePassword: 'Title,Url,Username,Password,OTPAuth,Favorite,Archived,Tags,Notes',
    bitwarden: 'folder,favorite,type,name,notes,fields,reprompt,login_uri,login_username,login_password,login_totp',
    lastPass: 'url,username,password,totp,extra,name,grouping,fav',
    dashlane: 'username,username2,username3,title,password,note,url,category,otpSecret',
    protonPass: 'type,name,url,email,username,password,note,totp,createTime,modifyTime,vault',
  };
  const VALUES: Record<string, string> = { url: 'https://a.test/login', username: 'ada', password: 'pw-1' };

  it.each(Object.entries(HEADERS))('reads the %s header', (_name, header) => {
    const columns = header.split(',').map((column) => column.replace(/"/g, '').toLowerCase());
    const aliases: Record<string, string> = {
      url: 'url',
      login_uri: 'url',
      username: 'username',
      login_username: 'username',
      password: 'password',
      login_password: 'password',
    };
    const row = columns.map((column) => VALUES[aliases[column] ?? ''] ?? '').join(',');
    const result = parseBrowserPasswordCsv(`${header}\n${row}\n`);
    expect(result.error).toBeUndefined();
    expect(result.rows.map(({ url, username, password }) => ({ url, username, password }))).toEqual([VALUES]);
  });

  it('answers too-large over 1 MiB', () => {
    const text = 'url,username,password\n' + 'https://a.test,ada,x\n'.repeat(60_000);
    expect(parseBrowserPasswordCsv(text)).toEqual({ rows: [], invalid: 0, error: 'too-large' });
  });

  it('answers too-many-rows over the row limit', () => {
    const text = 'url,username,password\n' + 'https://a.test,ada,x\n'.repeat(BROWSER_PASSWORD_CSV_MAX_ROWS + 1);
    expect(parseBrowserPasswordCsv(text).error).toBe('too-many-rows');
  });

  it('answers missing-columns without URL and password columns', () => {
    expect(parseBrowserPasswordCsv('title,notes\nA,B\n').error).toBe('missing-columns');
  });

  it('answers malformed-csv for an unclosed quote', () => {
    expect(parseBrowserPasswordCsv('url,username,password\nhttps://a.test,ada,"x\n').error).toBe('malformed-csv');
  });
});
