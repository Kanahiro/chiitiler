import * as z from 'zod';

import { factory } from '../factory.js';

/** CRS definitions, for clients showing the tiles (MapLibre GL JS's addProjection takes the grid). */
const list = factory.defineHandler(async (c) => {
    const { crs } = c.var.options;
    if (!crs) return [];
    return await Promise.all(
        crs.ids.map(async (id) => {
            const projjson = (await crs.get(id))?.projjson;
            return { id, name: (projjson as { name?: string })?.name ?? id };
        }),
    );
});

const show = factory.defineHandler({ param: z.object({ id: z.string() }) })(
    async (c, { param }) =>
        (await c.var.options.crs?.get(param.id)) ?? c.text('unknown crs', 404),
);

export { list, show };
