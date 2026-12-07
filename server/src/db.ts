import './env';
import { PrismaClient } from '@prisma/client';

const globalForPrisma = globalThis as unknown as { prisma?: PrismaClient };

/**
 * Supabase's Transaction Pooler (port 6543 / pooler.supabase.com) runs PgBouncer
 * in transaction mode, which rejects Prisma prepared statements unless
 * `pgbouncer=true` is present in the connection string.
 *
 * Manipulates only the query string so credentials/special characters in the
 * authority section are never re-encoded.
 */
function resolveDatabaseUrl(): string | undefined {
  const raw = process.env.DATABASE_URL?.trim();
  if (!raw || !/^postgres(ql)?:\/\//i.test(raw)) return raw;

  const qIndex = raw.indexOf('?');
  const base = qIndex === -1 ? raw : raw.slice(0, qIndex);
  const query = qIndex === -1 ? '' : raw.slice(qIndex + 1);

  const isPooler = /:6543(\/|$)/.test(base) || base.includes('pooler.supabase.com');
  if (!isPooler) return raw;

  const params = new URLSearchParams(query);
  if (!params.has('pgbouncer')) params.set('pgbouncer', 'true');
  const currentLimit = params.get('connection_limit');
  if (!currentLimit || currentLimit === '1') {
    params.set('connection_limit', '5');
  }
  if (!params.has('connect_timeout')) params.set('connect_timeout', '30');
  if (!params.has('pool_timeout')) params.set('pool_timeout', '30');

  return `${base}?${params.toString()}`;
}

const datasourceUrl = resolveDatabaseUrl();

export const prisma =
  globalForPrisma.prisma ??
  new PrismaClient({
    ...(datasourceUrl ? { datasources: { db: { url: datasourceUrl } } } : {}),
    log: process.env.PRISMA_LOG === 'true' ? ['query', 'warn', 'error'] : ['warn', 'error'],
  });

globalForPrisma.prisma = prisma;

export async function disconnect(): Promise<void> {
  await prisma.$disconnect();
}
