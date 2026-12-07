/* eslint-disable no-console */
/**
 * Idempotent development/admin provisioning script for HR Admin and Employee accounts.
 *
 * Usage:
 *   PROVISION_HR_PASSWORD="..." PROVISION_EMPLOYEE_PASSWORD="..." npm --prefix server run accounts:provision
 *   PROVISION_API_URL="https://..." PROVISION_ADMIN_EMAIL="admin@acme.test" PROVISION_ADMIN_PASSWORD="..." \
 *     PROVISION_HR_PASSWORD="..." PROVISION_EMPLOYEE_PASSWORD="..." npm --prefix server run accounts:provision
 *
 * Strictly reads passwords from environment variables and never prints plain passwords or hashes.
 */
import '../src/env';
import { prisma } from '../src/db';
import { hashPassword, passwordProblems } from '../src/auth/password';
import { rebuildSubtreePaths } from '../src/services/hierarchy.service';
import { ensureBalances } from '../src/services/leave.service';

type AccountSpec = {
  email: string;
  employeeCode: string;
  firstName: string;
  lastName: string;
  roleKey: string;
  departmentCode: string;
  positionCode: string;
  designation: string;
  managerEmail?: string;
  passwordEnv: 'PROVISION_HR_PASSWORD' | 'PROVISION_EMPLOYEE_PASSWORD';
};

const TARGET_ACCOUNTS: AccountSpec[] = [
  {
    email: 'hr@acme.test',
    employeeCode: 'EMP002',
    firstName: 'Priya',
    lastName: 'Nair',
    roleKey: 'HR_ADMIN',
    departmentCode: 'HR',
    positionCode: 'MGR_HR',
    designation: 'HR Manager',
    passwordEnv: 'PROVISION_HR_PASSWORD',
  },
  {
    email: 'ananya@acme.test',
    employeeCode: 'EMP006',
    firstName: 'Ananya',
    lastName: 'Rao',
    roleKey: 'EMPLOYEE',
    departmentCode: 'ENG',
    positionCode: 'SR_SWE',
    designation: 'Senior Software Engineer',
    managerEmail: 'lead@acme.test',
    passwordEnv: 'PROVISION_EMPLOYEE_PASSWORD',
  },
];

function readRequiredPassword(envName: string): string {
  const value = process.env[envName]?.trim() ?? '';
  if (!value) {
    throw new Error(`Missing required environment variable: ${envName}`);
  }
  const problems = passwordProblems(value);
  if (problems.length) {
    throw new Error(`${envName} does not meet password requirements (needs ${problems.join(', ')})`);
  }
  return value;
}

async function provisionDirectPrisma(): Promise<void> {
  const year = new Date().getUTCFullYear();

  for (const spec of TARGET_ACCOUNTS) {
    const email = spec.email.toLowerCase().trim();
    const role = await prisma.role.findUnique({ where: { key: spec.roleKey } });
    if (!role) throw new Error(`Required role ${spec.roleKey} not found in database`);

    const existing = await prisma.user.findUnique({
      where: { email },
      include: { role: true },
    });

    if (existing) {
      const updates: { status?: string; deactivatedAt?: null; roleId?: string; mustChangePassword?: boolean } = {};
      if (existing.status !== 'ACTIVE') {
        updates.status = 'ACTIVE';
        updates.deactivatedAt = null;
      }
      if (existing.roleId !== role.id) {
        updates.roleId = role.id;
      }
      if (existing.mustChangePassword) {
        updates.mustChangePassword = false;
      }

      if (Object.keys(updates).length > 0) {
        await prisma.user.update({ where: { id: existing.id }, data: updates });
        console.log(`[provision] updated ${email}: ${Object.keys(updates).join(', ')}`);
      } else {
        console.log(`[provision] verified ${email}: already ACTIVE with role ${spec.roleKey}`);
      }

      await rebuildSubtreePaths(existing.id);
      await ensureBalances(existing.id, year);
      continue;
    }

    const password = readRequiredPassword(spec.passwordEnv);
    const [dept, position, manager, codeTaken] = await Promise.all([
      prisma.department.findUnique({ where: { code: spec.departmentCode } }),
      prisma.position.findUnique({ where: { code: spec.positionCode } }),
      spec.managerEmail
        ? prisma.user.findUnique({ where: { email: spec.managerEmail.toLowerCase().trim() }, select: { id: true } })
        : Promise.resolve(null),
      prisma.user.findUnique({ where: { employeeCode: spec.employeeCode }, select: { id: true } }),
    ]);

    if (!dept) throw new Error(`Department ${spec.departmentCode} not found`);
    if (!position) throw new Error(`Position ${spec.positionCode} not found`);
    if (spec.managerEmail && !manager) throw new Error(`Manager ${spec.managerEmail} not found`);
    if (codeTaken) throw new Error(`Employee code ${spec.employeeCode} is already assigned to another user`);

    const created = await prisma.user.create({
      data: {
        employeeCode: spec.employeeCode,
        email,
        passwordHash: await hashPassword(password),
        firstName: spec.firstName,
        lastName: spec.lastName,
        roleId: role.id,
        positionId: position.id,
        departmentId: dept.id,
        managerId: manager?.id ?? null,
        designation: spec.designation,
        dateOfJoining: new Date(),
        timezone: 'Asia/Kolkata',
        mustChangePassword: false,
        status: 'ACTIVE',
      },
      select: { id: true, email: true, employeeCode: true, status: true },
    });

    await rebuildSubtreePaths(created.id);
    await ensureBalances(created.id, year);
    console.log(`[provision] created ${created.email} (${created.employeeCode}, role=${spec.roleKey}, status=${created.status})`);
  }
}

async function provisionViaApi(apiUrl: string): Promise<void> {
  const base = apiUrl.replace(/\/$/, '');
  const adminEmail = (process.env.PROVISION_ADMIN_EMAIL || 'admin@acme.test').toLowerCase().trim();
  const adminPassword = process.env.PROVISION_ADMIN_PASSWORD || process.env.SEED_PASSWORD || '';
  if (!adminPassword) {
    throw new Error('PROVISION_ADMIN_PASSWORD (or SEED_PASSWORD) is required for API provisioning');
  }

  const loginRes = await fetch(`${base}/api/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email: adminEmail, password: adminPassword }),
  });
  const loginData = (await loginRes.json()) as { accessToken?: string; error?: { message?: string } };
  if (!loginRes.ok || !loginData.accessToken) {
    throw new Error(`Admin API login failed (${loginRes.status}): ${loginData.error?.message ?? 'unknown error'}`);
  }

  const headers = {
    authorization: `Bearer ${loginData.accessToken}`,
    'content-type': 'application/json',
  };

  try {
    const [empRes, roleRes, deptRes, posRes] = await Promise.all([
      fetch(`${base}/api/employees?pageSize=200`, { headers }),
      fetch(`${base}/api/org/roles`, { headers }),
      fetch(`${base}/api/org/departments`, { headers }),
      fetch(`${base}/api/positions`, { headers }),
    ]);

    if (!empRes.ok || !roleRes.ok || !deptRes.ok || !posRes.ok) {
      throw new Error('Failed to load reference metadata from API');
    }

    const employees = ((await empRes.json()) as { data: Array<{ id: string; email: string; employeeCode: string; status: string; role: { id: string; key: string } }> }).data;
    const roles = ((await roleRes.json()) as { data: Array<{ id: string; key: string }> }).data;
    const depts = ((await deptRes.json()) as { data: Array<{ id: string; code: string }> }).data;
    const positions = ((await posRes.json()) as { data: Array<{ id: string; code: string }> }).data;

    for (const spec of TARGET_ACCOUNTS) {
      const email = spec.email.toLowerCase().trim();
      const role = roles.find((r) => r.key === spec.roleKey);
      if (!role) throw new Error(`Role ${spec.roleKey} not found`);

      const existing = employees.find((u) => u.email.toLowerCase() === email);
      if (existing) {
        if (existing.status !== 'ACTIVE') {
          const stRes = await fetch(`${base}/api/employees/${existing.id}/status`, {
            method: 'POST',
            headers,
            body: JSON.stringify({ status: 'ACTIVE' }),
          });
          if (!stRes.ok) throw new Error(`Failed to activate ${email} (${stRes.status})`);
          console.log(`[provision] activated existing account ${email}`);
        }
        if (existing.role?.id !== role.id) {
          const patchRes = await fetch(`${base}/api/employees/${existing.id}`, {
            method: 'PATCH',
            headers,
            body: JSON.stringify({ roleId: role.id }),
          });
          if (!patchRes.ok) throw new Error(`Failed to update role for ${email} (${patchRes.status})`);
          console.log(`[provision] updated role for ${email} -> ${spec.roleKey}`);
        }
        if (existing.status === 'ACTIVE' && existing.role?.id === role.id) {
          console.log(`[provision] verified ${email}: already ACTIVE with role ${spec.roleKey}`);
        }
        continue;
      }

      const password = readRequiredPassword(spec.passwordEnv);
      const dept = depts.find((d) => d.code === spec.departmentCode);
      const position = positions.find((p) => p.code === spec.positionCode);
      const manager = spec.managerEmail
        ? employees.find((u) => u.email.toLowerCase() === spec.managerEmail!.toLowerCase())
        : undefined;

      if (!dept) throw new Error(`Department ${spec.departmentCode} not found`);
      if (!position) throw new Error(`Position ${spec.positionCode} not found`);
      if (spec.managerEmail && !manager) throw new Error(`Manager ${spec.managerEmail} not found`);
      if (employees.some((u) => u.employeeCode === spec.employeeCode)) {
        throw new Error(`Employee code ${spec.employeeCode} already in use`);
      }

      const createRes = await fetch(`${base}/api/employees`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          employeeCode: spec.employeeCode,
          firstName: spec.firstName,
          lastName: spec.lastName,
          email,
          password,
          roleId: role.id,
          positionId: position.id,
          departmentId: dept.id,
          ...(manager ? { managerId: manager.id } : {}),
          designation: spec.designation,
        }),
      });
      if (!createRes.ok) {
        const errBody = await createRes.text();
        throw new Error(`Failed to create ${email} (${createRes.status}): ${errBody}`);
      }
      // Server creates the account ACTIVE with mustChangePassword=false, calls rebuildSubtreePaths + ensureBalances.
      console.log(`[provision] created ${email} (${spec.employeeCode}, role=${spec.roleKey}, status=ACTIVE)`);
    }
  } finally {
    await fetch(`${base}/api/auth/logout`, { method: 'POST', headers }).catch(() => {});
  }
}

async function main(): Promise<void> {
  const apiUrl = process.env.PROVISION_API_URL?.trim();
  if (apiUrl) {
    await provisionViaApi(apiUrl);
    return;
  }
  await provisionDirectPrisma();
}

main()
  .catch((err) => {
    console.error('[provision] failed:', err instanceof Error ? err.message : err);
    process.exit(1);
  })
  .finally(async () => {
    await prisma.$disconnect().catch(() => {});
  });
