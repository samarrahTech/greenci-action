import * as core from '@actions/core';
import { uploadTraces } from '../src/trace-uploader';

jest.mock('@actions/core');

const mockExistsSync = jest.fn();
const mockReaddirSync = jest.fn();
const mockReadFileSync = jest.fn();
const mockStatSync = jest.fn();
jest.mock('fs', () => {
  const actual = jest.requireActual('fs');
  return {
    ...actual,
    existsSync: (...args: unknown[]) => mockExistsSync(...args),
    readdirSync: (...args: unknown[]) => mockReaddirSync(...args),
    readFileSync: (...args: unknown[]) => mockReadFileSync(...args),
    statSync: (...args: unknown[]) => mockStatSync(...args),
  };
});

describe('uploadTraces', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    global.fetch = jest.fn();
    mockStatSync.mockReturnValue({ size: 1024 });
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('should do nothing when directory does not exist', async () => {
    mockExistsSync.mockReturnValue(false);
    await uploadTraces(
      '/results',
      '/specs',
      'https://api.greenci.ai',
      'mock-key',
      'proj-1',
      'run-1'
    );
    expect(global.fetch).not.toHaveBeenCalled();
  });

  it('should do nothing when no zip files found', async () => {
    mockExistsSync.mockReturnValue(true);
    mockReaddirSync.mockReturnValue([]);
    await uploadTraces(
      '/results',
      '/specs',
      'https://api.greenci.ai',
      'mock-key',
      'proj-1',
      'run-1'
    );
    expect(global.fetch).not.toHaveBeenCalled();
    expect(core.info).toHaveBeenCalledWith(expect.stringContaining('No trace files'));
  });

  it('should upload zip files', async () => {
    mockExistsSync.mockReturnValue(true);
    mockReaddirSync.mockReturnValue([{ name: 'trace.zip', isDirectory: () => false }]);
    mockReadFileSync.mockReturnValue(Buffer.from('fake-zip-data'));
    (global.fetch as jest.Mock).mockResolvedValue({ ok: true });

    await uploadTraces(
      '/results',
      '/specs',
      'https://api.greenci.ai',
      'mock-key',
      'proj-1',
      'run-1'
    );

    expect(global.fetch).toHaveBeenCalledWith(
      'https://api.greenci.ai/v1/traces',
      expect.objectContaining({
        method: 'POST',
        headers: expect.objectContaining({ Authorization: 'Bearer mock-key' }),
      })
    );
  });

  it('should skip traces over the 50MB API limit without uploading', async () => {
    mockExistsSync.mockReturnValue(true);
    mockReaddirSync.mockReturnValue([{ name: 'trace.zip', isDirectory: () => false }]);
    mockStatSync.mockReturnValue({ size: 51 * 1024 * 1024 });

    await uploadTraces(
      '/results',
      '/specs',
      'https://api.greenci.ai',
      'mock-key',
      'proj-1',
      'run-1'
    );

    expect(global.fetch).not.toHaveBeenCalled();
    expect(core.warning).toHaveBeenCalledWith(
      expect.stringContaining('exceeds the 50MB trace limit')
    );
  });

  it('should warn on upload failure', async () => {
    mockExistsSync.mockReturnValue(true);
    mockReaddirSync.mockReturnValue([{ name: 'trace.zip', isDirectory: () => false }]);
    mockReadFileSync.mockReturnValue(Buffer.from('data'));
    (global.fetch as jest.Mock).mockResolvedValue({
      ok: false,
      status: 500,
      statusText: 'Server Error',
    });

    await uploadTraces(
      '/results',
      '/specs',
      'https://api.greenci.ai',
      'mock-key',
      'proj-1',
      'run-1'
    );
    expect(core.warning).toHaveBeenCalledWith(expect.stringContaining('Trace upload failed'));
  });

  it('should warn on fetch error', async () => {
    mockExistsSync.mockReturnValue(true);
    mockReaddirSync.mockReturnValue([{ name: 'trace.zip', isDirectory: () => false }]);
    mockReadFileSync.mockReturnValue(Buffer.from('data'));
    (global.fetch as jest.Mock).mockRejectedValue(new Error('Network error'));

    await uploadTraces(
      '/results',
      '/specs',
      'https://api.greenci.ai',
      'mock-key',
      'proj-1',
      'run-1'
    );
    expect(core.warning).toHaveBeenCalledWith(expect.stringContaining('Trace upload error'));
  });

  // GC-099: page-snapshot: false keeps the page out of heal requests, but a
  // trace archive carries the same page.
  it('warns that traces still carry the page when page-snapshot is off and a trace is sent', async () => {
    mockExistsSync.mockReturnValue(true);
    mockReaddirSync.mockReturnValue([{ name: 'trace.zip', isDirectory: () => false }]);
    mockReadFileSync.mockReturnValue(Buffer.from('fake-zip-data'));
    (global.fetch as jest.Mock).mockResolvedValue({ ok: true });

    await uploadTraces(
      '/results',
      '/specs',
      'https://api.greenci.ai',
      'mock-key',
      'proj-1',
      'run-1',
      false
    );

    expect(core.warning).toHaveBeenCalledWith(
      expect.stringContaining('1 Playwright trace archive(s) are still uploaded')
    );
    expect(global.fetch).toHaveBeenCalled();
  });

  it('does not warn on a run with no trace to send, or with page snapshots on', async () => {
    mockExistsSync.mockReturnValue(true);
    mockReaddirSync.mockReturnValue([]);
    await uploadTraces(
      '/results',
      '/specs',
      'https://api.greenci.ai',
      'mock-key',
      'proj-1',
      'run-1',
      false
    );

    mockReaddirSync.mockReturnValue([{ name: 'trace.zip', isDirectory: () => false }]);
    mockReadFileSync.mockReturnValue(Buffer.from('fake-zip-data'));
    (global.fetch as jest.Mock).mockResolvedValue({ ok: true });
    await uploadTraces(
      '/results',
      '/specs',
      'https://api.greenci.ai',
      'mock-key',
      'proj-1',
      'run-1',
      true
    );

    expect(core.warning).not.toHaveBeenCalledWith(expect.stringContaining('still uploaded'));
  });
});
