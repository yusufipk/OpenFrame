import { describe, expect, it } from 'vitest';
import { cdnDownloadFileName, versionDownloadStem } from '@/lib/download-file-name';

describe('versionDownloadStem', () => {
  it('uses the version label when there is one', () => {
    expect(
      versionDownloadStem('Magi 2 İlk Video', { versionLabel: '1.1 v3', versionNumber: 4 })
    ).toBe('Magi 2 İlk Video 1.1 v3');
  });

  it('falls back to the version number', () => {
    expect(versionDownloadStem('Tripo', { versionLabel: '  ', versionNumber: 2 })).toBe('Tripo v2');
  });

  it('strips characters file systems reject', () => {
    expect(versionDownloadStem('a/b:c', { versionLabel: null, versionNumber: 1 })).toBe('a-b-c v1');
  });
});

describe('cdnDownloadFileName', () => {
  it('takes the extension from the content type', () => {
    expect(cdnDownloadFileName('Magi 2 İlk Video - 1.1 v3', 'x', 'video/quicktime')).toBe(
      'Magi 2 İlk Video - 1.1 v3.mov'
    );
    expect(cdnDownloadFileName('clip', 'x', 'video/mp4; charset=binary')).toBe('clip.mp4');
  });

  it('falls back to mp4 for a type it does not know', () => {
    expect(cdnDownloadFileName('clip', 'x', 'application/octet-stream')).toBe('clip.mp4');
    expect(cdnDownloadFileName('clip', 'x', null)).toBe('clip.mp4');
  });

  it('never lets the requested name choose the extension', () => {
    expect(cdnDownloadFileName('invoice.exe', 'x', 'video/mp4')).toBe('invoice.exe.mp4');
  });

  it('uses the fallback stem when the requested one is missing or empty after cleaning', () => {
    expect(cdnDownloadFileName(null, 'Tripo v2', 'video/mp4')).toBe('Tripo v2.mp4');
    expect(cdnDownloadFileName('   ', 'Tripo v2', 'video/mp4')).toBe('Tripo v2.mp4');
  });

  it('cleans and caps the requested name', () => {
    const name = cdnDownloadFileName(`a"b\r\n${'x'.repeat(300)}`, 'x', 'video/mp4');
    expect(name).not.toMatch(/["\r\n]/);
    expect(name.length).toBeLessThanOrEqual(150 + '.mp4'.length);
  });
});
