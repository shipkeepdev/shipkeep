import { Injectable } from '@nestjs/common';

import { PrismaUnitOfWork } from '../../../platform/prisma/prisma-unit-of-work';
import type { ImageNeedsStore } from '../application/ports';
import type { ImageNeeds, ImageRelease } from '../domain/server-images';

/** Who needs an image, across an organization's applications and databases (ADR 0030, #217). */
@Injectable()
export class PrismaImageNeedsStore implements ImageNeedsStore {
  constructor(private readonly database: PrismaUnitOfWork) {}

  async of(organizationId: string, digests: readonly string[]): Promise<ImageNeeds> {
    const { client } = this.database;
    // A configuration can be large and an application has many releases: only the one field is read.
    const releases = await client.$queryRaw<ImageRelease[]>`
      SELECT r.application_id AS "applicationId", r.number, r.image, r.image_digest AS digest,
        r.config #> '{deploy,keep_images}' AS "keepImages",
        max(d.finished_at) FILTER (WHERE d.state IN ('succeeded', 'rolled_back')) AS "ranAt",
        coalesce(bool_or(d.finished_at IS NULL OR d.restoring), false)
          OR EXISTS (SELECT 1 FROM allocations a WHERE a.release_id = r.id AND a.state = 'placed')
          AS needed
      FROM releases r LEFT JOIN deployments d ON d.release_id = r.id
      WHERE r.organization_id = ${organizationId}::uuid AND r.image_digest IS NOT NULL
        AND r.application_id IN (
          SELECT o.application_id FROM releases o
          WHERE o.organization_id = ${organizationId}::uuid
            AND o.image_digest = ANY(${[...digests]}::text[]))
      GROUP BY r.id`;
    // Any allocation, whatever its state: a stopped database starts again with the same image.
    const placed = await client.allocation.findMany({
      where: { organizationId, databaseId: { not: null } },
      select: {
        nodeId: true,
        database: { select: { engine: true, major: true, image: true, previousImage: true } },
      },
    });
    const tests = await client.restoreTest.findMany({
      where: { organizationId, clearedAt: null },
      select: { nodeId: true, backup: { select: { engine: true, major: true } } },
    });
    return {
      releases,
      databases: [
        ...placed.flatMap(({ nodeId, database }) =>
          database
            ? [
                {
                  nodeId,
                  engine: database.engine,
                  major: database.major,
                  images: [database.image, database.previousImage].filter(
                    (image) => image !== null,
                  ),
                },
              ]
            : [],
        ),
        ...tests.map(({ nodeId, backup }) => ({ nodeId, ...backup, images: [] })),
      ],
    };
  }
}
