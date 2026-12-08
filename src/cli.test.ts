import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

import cluster from 'node:cluster';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { availableParallelism, tmpdir } from 'node:os';

import { readConfig, run } from './cli.js';
import * as server from './server/index.js';
import * as caches from './cache/index.js';

vi.mock('node:cluster', () => ({
    default: {
        get isPrimary() {
            return true;
        },
        fork: vi.fn(),
    },
}));

beforeEach(() => {
    vi.mocked(cluster.fork).mockReset();
});

afterEach(() => {
    vi.restoreAllMocks();
});

/** Run with `env`, returning the options the server was started with (if it was). */
async function start(env: Record<string, string>, args: string[] = []) {
    let options: server.InitServerOptions | undefined;
    vi.spyOn(server, 'initServer').mockImplementation((opts) => {
        options = opts;
        return { app: {} as any, start: vi.fn() };
    });
    await run(args, env);
    return options;
}

const backing = (name: string) => ({
    name,
    get: vi.fn().mockResolvedValue(undefined),
    set: vi.fn().mockResolvedValue(undefined),
});

describe('configuration', () => {
    it('defaults', () => {
        const config = readConfig({});
        expect(config.cache.name).toBe('none');
        expect(config.port).toBe(3000);
        expect(config.debug).toBe(false);
        expect(config.processes).toBe(1);
        expect(config.maxSize).toBe(4096);
        expect(config.maxRenders).toBeUndefined(); // no limit
        expect(readConfig({ CHIITILER_MAX_RENDERS: '64' }).maxRenders).toBe(64);
        expect(config.cacheControl).toBeUndefined();
        expect(config.skipFailedResources).toBe(false);
        expect(config.corsOrigins).toBeUndefined();
    });

    it('reads every option from the environment', () => {
        const config = readConfig({
            CHIITILER_CACHE_METHOD: 'file',
            CHIITILER_PORT: '8989',
            CHIITILER_DEBUG: 'true',
            CHIITILER_PROCESSES: '2',
            CHIITILER_MAX_SIZE: '2048',
            CHIITILER_CACHE_CONTROL: 'public, max-age=60',
            CHIITILER_SKIP_FAILED_RESOURCES: 'true',
            CHIITILER_CORS: 'https://a.example, https://b.example',
        });
        expect(config.cache.name).toBe('file');
        expect(config.port).toBe(8989);
        expect(config.debug).toBe(true);
        expect(config.processes).toBe(2);
        expect(config.maxSize).toBe(2048);
        expect(config.cacheControl).toBe('public, max-age=60');
        expect(config.skipFailedResources).toBe(true);
        expect(config.corsOrigins).toEqual([
            'https://a.example',
            'https://b.example',
        ]);
    });

    it('treats empty values as unset', () => {
        const config = readConfig({
            CHIITILER_PORT: '',
            CHIITILER_CACHE_METHOD: ' ',
            CHIITILER_CORS: '',
        });
        expect(config.port).toBe(3000);
        expect(config.cache.name).toBe('none');
        expect(config.corsOrigins).toBeUndefined();
    });

    it.each([
        ['CHIITILER_CACHE_METHOD', 'redis', 'CHIITILER_CACHE_METHOD must be'],
        ['CHIITILER_DEBUG', 'yes', 'CHIITILER_DEBUG must be true or false'],
        ['CHIITILER_PORT', '-1', 'CHIITILER_PORT must be an integer'],
        ['CHIITILER_PORT', 'http', 'CHIITILER_PORT must be an integer'],
        ['CHIITILER_PROCESSES', '1.5', 'CHIITILER_PROCESSES must be'],
        ['CHIITILER_PROCESSES', '-1', 'CHIITILER_PROCESSES must be'],
        ['CHIITILER_MAX_SIZE', '0', 'CHIITILER_MAX_SIZE must be'],
        ['CHIITILER_CACHE_TTL_SEC', 'x', 'CHIITILER_CACHE_TTL_SEC must be'],
    ])('rejects %s=%s', (name, value, error) => {
        expect(() => readConfig({ [name]: value })).toThrow(error);
    });

    it('reads CRSs from CHIITILER_CRS_DIR when requested', async () => {
        const dir = mkdtempSync(join(tmpdir(), 'chiitiler-crs-'));
        try {
            const utm = {
                projjson: { type: 'ProjectedCRS' },
                tileMatrixSet: { origin: [0, 0], extentAtZoom0: 1 },
            };
            writeFileSync(join(dir, 'EPSG-32654.json'), JSON.stringify(utm));
            writeFileSync(join(dir, 'README.md'), 'not a CRS');
            const crs = readConfig({ CHIITILER_CRS_DIR: dir }).crs;
            expect(crs?.ids).toEqual(['EPSG-32654']);
            expect(await crs?.get('EPSG-32654')).toEqual(utm);
            for (const id of ['README', 'missing', '../EPSG-32654', 'toString'])
                expect(await crs?.get(id), id).toBeUndefined();
            expect(readConfig({}).crs?.ids).toContain('EPSG-4326');
            // read once, at startup: an invalid file stops it
            writeFileSync(join(dir, 'bad.json'), '{"projjson": "EPSG:4326"}');
            expect(() => readConfig({ CHIITILER_CRS_DIR: dir })).toThrow(
                'bad.json has no projjson',
            );
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    });

    it.each([
        ['s3', 'CHIITILER_S3CACHE_BUCKET'],
        ['gcs', 'CHIITILER_GCS_CACHE_BUCKET'],
    ])('requires a bucket for the %s cache', (method, name) => {
        expect(() => readConfig({ CHIITILER_CACHE_METHOD: method })).toThrow(
            `${name} is required`,
        );
    });
});

describe('run chiitiler', () => {
    it('starts without arguments', async () => {
        expect(await start({})).toBeDefined();
    });

    it.each([['tile-server'], ['--port', '3000'], ['-D']])(
        'rejects command-line arguments: %j',
        async (...args) => {
            const init = vi.spyOn(server, 'initServer');
            await expect(run(args, {})).rejects.toThrow(
                'chiitiler takes no command-line arguments but generate-tile',
            );
            expect(init).not.toHaveBeenCalled();
        },
    );

    it('applies front-cache limits', async () => {
        let now = 1;
        vi.spyOn(performance, 'now').mockImplementation(() => now);
        const file = backing('file');
        vi.spyOn(caches, 'fileCache').mockReturnValue(file);
        const options = await start({
            CHIITILER_CACHE_METHOD: 'file',
            CHIITILER_FRONT_CACHE_TTL_SEC: '2',
            CHIITILER_FRONT_CACHE_MAX_BYTES: '6',
        });
        await options!.cache.set('a', Buffer.from('aaa'));
        await options!.cache.set('b', Buffer.from('bbbb'));
        expect(await options!.cache.get('a')).toBeUndefined();
        expect(await options!.cache.get('b')).toEqual(Buffer.from('bbbb'));
        now += 2001;
        expect(await options!.cache.get('b')).toBeUndefined();
        expect(file.get.mock.calls).toEqual([['a'], ['b']]);
    });

    it.each([
        ['CHIITILER_FRONT_CACHE_TTL_SEC', '-1', 'ttlSeconds'],
        ['CHIITILER_FRONT_CACHE_TTL_SEC', 'invalid', 'must be a number'],
        ['CHIITILER_FRONT_CACHE_TTL_SEC', 'Infinity', 'ttlSeconds'],
        ['CHIITILER_FRONT_CACHE_MAX_BYTES', '1.5', 'maxBytes'],
        ['CHIITILER_FRONT_CACHE_MAX_BYTES', 'invalid', 'must be a number'],
    ])('rejects invalid %s=%s before startup', async (name, value, error) => {
        vi.spyOn(caches, 'fileCache').mockReturnValue(backing('file'));
        const init = vi.spyOn(server, 'initServer');
        await expect(
            run([], { CHIITILER_CACHE_METHOD: 'file', [name]: value }),
        ).rejects.toThrow(error);
        expect(init).not.toHaveBeenCalled();
    });

    it.each([
        'CHIITILER_FRONT_CACHE_TTL_SEC',
        'CHIITILER_FRONT_CACHE_MAX_BYTES',
    ])('disables the front cache when %s is zero', async (name) => {
        const file = backing('file');
        vi.spyOn(caches, 'fileCache').mockReturnValue(file);
        const options = await start({
            CHIITILER_CACHE_METHOD: 'file',
            [name]: '0',
        });
        expect(options!.cache).toBe(file);
    });

    it.each(['file', 's3', 'gcs', 'none'] as const)(
        'front cache for %s',
        async (method) => {
            const factory =
                method === 'none' ? 'noneCache' : (`${method}Cache` as const);
            const cache = backing(method);
            cache.get.mockResolvedValue(Buffer.from('value'));
            vi.spyOn(caches, factory).mockReturnValue(cache);
            const options = await start({
                CHIITILER_CACHE_METHOD: method,
                CHIITILER_S3CACHE_BUCKET: 'bucket',
                CHIITILER_GCS_CACHE_BUCKET: 'bucket',
            });
            await options!.cache.get('key');
            await options!.cache.get('key');
            expect(cache.get).toHaveBeenCalledTimes(1);
        },
    );

    it.each([
        { env: undefined, count: 1 },
        { env: '2', count: 2 },
        { env: '0', count: availableParallelism() },
    ])('processes=$env forks $count', async ({ env, count }) => {
        vi.spyOn(cluster, 'isPrimary', 'get').mockReturnValue(true);
        const fork = vi.spyOn(cluster, 'fork').mockReturnValue({} as any);
        const options = await start(
            env === undefined ? {} : { CHIITILER_PROCESSES: env },
        );
        expect(fork).toHaveBeenCalledTimes(count === 1 ? 0 : count);
        expect(options === undefined).toBe(count !== 1);
        // Workers split the thread pool between them.
        if (count !== 1)
            expect(fork).toHaveBeenCalledWith({
                UV_THREADPOOL_SIZE: String(
                    Math.max(
                        1,
                        Math.floor(
                            (Number(process.env.UV_THREADPOOL_SIZE) ||
                                availableParallelism()) / count,
                        ),
                    ),
                ),
            });
    });

    it('starts a cluster worker without forking again', async () => {
        vi.spyOn(cluster, 'isPrimary', 'get').mockReturnValue(false);
        const fork = vi.spyOn(cluster, 'fork').mockReturnValue({} as any);
        const options = await start({ CHIITILER_PROCESSES: '2' });
        expect(fork).not.toHaveBeenCalled();
        expect(options).toBeDefined();
    });
});
