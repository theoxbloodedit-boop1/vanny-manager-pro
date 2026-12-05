/**
 * Business permission matrix (ADR-0001 binding rule 1, Gate 1).
 *
 * This is the SOLE source of truth for role → business permission.
 * `authorize()` is the only authorization entry point in feature code —
 * there is no `role === "owner"` comparison anywhere else.
 *
 * Org-MANAGEMENT permissions (invite, change role, delete org) live in
 * `org-roles.ts` and are enforced by the Better Auth organization plugin —
 * a deliberately separate layer, so a business-permission bug can never
 * grant org-admin powers.
 */

export const PERMISSIONS = [
  // catalog
  "products.view",
  "products.create",
  "products.update",
  "products.delete",
  "categories.manage",
  "promotions.manage",
  // inventory
  "inventory.view",
  "inventory.adjust",
  "inventory.transfer",
  // sales
  "sales.create",
  // Owner-only by default: monetary exceptions require explicit owner authority.
  "sales.discount",
  "sales.credit",
  "sales.price_override",
  "sales.view",
  "sales.cancel",
  "sales.refund",
  // cash
  "cash.open",
  "cash.close",
  "cash.view",
  "cash.handover",
  // parties
  "customers.view",
  "customers.manage",
  "suppliers.view",
  "suppliers.manage",
  // money out
  "expenses.create",
  "expenses.view",
  // reporting
  "reports.view",
  "reports.export",
  // transfers & structure
  "transfers.manage",
  "branches.manage",
  // administration
  "org.settings.manage",
  "members.invite",
  "members.manage",
  "audit.view",
  // vault (coffre-fort, ADR-0022)
  "vault.view",
  "vault.deposit",
  "vault.manage",
] as const;

export type Permission = (typeof PERMISSIONS)[number];

export const ROLES = [
  "owner",
  "admin",
  "manager",
  "cashier",
  "seller",
  "stock_manager",
  "accountant",
] as const;

export type Role = (typeof ROLES)[number];

/**
 * Permissions that additionally require a `branch_access` row when a branch
 * context is supplied to `authorize()`. Everything else is org-level.
 */
export const BRANCH_SCOPED: ReadonlySet<Permission> = new Set<Permission>([
  "sales.create",
  "cash.open",
  "cash.close",
  "cash.handover",
  "inventory.adjust",
  "inventory.transfer",
  "expenses.create",
]);

const ALL: readonly Permission[] = PERMISSIONS;

const ADMIN: readonly Permission[] = [
  // everything except org settings and role management
  "products.view",
  "products.create",
  "products.update",
  "products.delete",
  "categories.manage",
  "promotions.manage",
  "inventory.view",
  "inventory.adjust",
  "inventory.transfer",
  "sales.create",
  "sales.view",
  "sales.cancel",
  "sales.refund",
  "cash.open",
  "cash.close",
  "cash.view",
  "cash.handover",
  "customers.view",
  "customers.manage",
  "suppliers.view",
  "suppliers.manage",
  "expenses.create",
  "expenses.view",
  "reports.view",
  "reports.export",
  "transfers.manage",
  "branches.manage",
  "members.invite",
  "audit.view",
  "vault.view",
  "vault.deposit",
  "vault.manage",
];

const MANAGER: readonly Permission[] = [
  "products.view",
  "inventory.view",
  "inventory.adjust",
  "sales.create",
  "sales.view",
  "sales.cancel",
  "cash.open",
  "cash.close",
  "cash.view",
  "cash.handover",
  "customers.view",
  "customers.manage",
  "expenses.create",
  "expenses.view",
  "reports.view",
  "transfers.manage",
  "vault.view",
  "vault.deposit",
];

export const ROLE_PERMISSIONS: Record<Role, readonly Permission[]> = {
  // The owner holds every business permission. Org management (delete org,
  // change roles) is theirs via the org layer (`org-roles.ts`).
  owner: ALL,
  admin: ADMIN,
  manager: MANAGER,
  // 0023: a cashier SELLS — the POS catalogue needs products.view (audit R1).
  cashier: ["cash.open", "cash.close", "cash.view", "sales.create", "sales.view", "customers.view", "customers.manage", "products.view"],
  seller: ["sales.create", "sales.view", "customers.view", "customers.manage", "products.view", "inventory.view"],
  stock_manager: [
    "inventory.view",
    "inventory.adjust",
    "inventory.transfer",
    "transfers.manage",
    "products.view",
    "suppliers.view",
  ],
  accountant: [
    "reports.view",
    "reports.export",
    "expenses.view",
    "sales.view",
    "cash.view",
    "customers.view",
    "audit.view",
    "vault.view",
  ],
};

function buildRoleSets(): Record<Role, ReadonlySet<Permission>> {
  const out = {} as Record<Role, ReadonlySet<Permission>>;
  for (const r of ROLES) out[r] = new Set(ROLE_PERMISSIONS[r]);
  return out;
}

const roleSets: Record<Role, ReadonlySet<Permission>> = buildRoleSets();

/**
 * Roles are stored comma-separated ("owner,admin") — see Better Auth's
 * `parseRoles`. Returns the distinct, trimmed role codes.
 */
export function parseRoleList(role: string): Role[] {
  const out = new Set<Role>();
  for (const raw of role.split(",")) {
    const r = raw.trim();
    if ((ROLES as readonly string[]).includes(r)) out.add(r as Role);
  }
  return [...out];
}

/** True if ANY of the (possibly multiple) roles grants the permission. */
export function roleHasPermission(role: string, permission: Permission): boolean {
  return parseRoleList(role).some((r) => roleSets[r].has(permission));
}

/**
 * 0023 — Permissions the Owner may switch on or off for ONE person, on top of
 * the role ("droits à la carte"). Org-management powers (members.manage,
 * org.settings.manage, branches.manage, vault.manage…) are deliberately NOT
 * delegable this way: they stay tied to the Owner / Admin roles.
 */
export const DELEGABLE_PERMISSIONS = [
  "sales.discount",
  "sales.credit",
  "sales.price_override",
  "sales.cancel",
  "sales.refund",
  "reports.view",
  "reports.export",
  "products.create",
  "products.update",
  "categories.manage",
  "promotions.manage",
  "inventory.view",
  "inventory.adjust",
  "inventory.transfer",
  "customers.manage",
  "suppliers.view",
  "suppliers.manage",
  "expenses.create",
  "expenses.view",
  "cash.open",
  "cash.close",
  "cash.view",
  "vault.view",
  "vault.deposit",
] as const satisfies readonly Permission[];

export type DelegablePermission = (typeof DELEGABLE_PERMISSIONS)[number];

const delegableSet: ReadonlySet<string> = new Set(DELEGABLE_PERMISSIONS);

export function isDelegable(p: string): p is DelegablePermission {
  return delegableSet.has(p);
}

/** Per-member adjustments decided by the Owner (member_controls row). */
export interface MemberAdjustments {
  grants?: readonly string[] | null;
  denies?: readonly string[] | null;
}

/**
 * Effective permissions = role permissions + delegable grants − delegable
 * denies. The Owner can never be restricted (an org must keep one person with
 * every power), and unknown / non-delegable codes are ignored.
 */
export function effectivePermissions(role: string, adj?: MemberAdjustments | null): Set<Permission> {
  const roles = parseRoleList(role);
  const out = new Set<Permission>();
  for (const r of roles) for (const p of ROLE_PERMISSIONS[r]) out.add(p);
  if (roles.includes("owner") || !adj) return out;
  for (const g of adj.grants ?? []) if (isDelegable(g)) out.add(g);
  for (const d of adj.denies ?? []) if (isDelegable(d)) out.delete(d);
  return out;
}

/** 0024 — one staff assignment (branch_access row) as seen by the RBAC. */
export interface AssignmentAdjustments {
  /** Role in this branch; null = the member's main role (pre-0024 rows). */
  role?: string | null;
  grants?: readonly string[] | null;
  denies?: readonly string[] | null;
}

/**
 * 0024 — Permissions of a person IN ONE BRANCH:
 *   role of the assignment (or main role) → person-wide Owner adjustments
 *   (0023) → this assignment's adjustments. Only delegable codes move.
 * An Owner is never restricted. A branch role NEVER leaks to another branch:
 * callers evaluate the assignment of the requested branch only.
 */
export function assignmentPermissions(
  memberRole: string,
  memberAdj: MemberAdjustments | null | undefined,
  a: AssignmentAdjustments,
): Set<Permission> {
  if (parseRoleList(memberRole).includes("owner")) return effectivePermissions(memberRole);
  const branchRole = a.role && parseRoleList(a.role).length > 0 && !parseRoleList(a.role).includes("owner") ? a.role : memberRole;
  const out = effectivePermissions(branchRole, memberAdj);
  for (const g of a.grants ?? []) if (isDelegable(g)) out.add(g);
  for (const d of a.denies ?? []) if (isDelegable(d)) out.delete(d);
  return out;
}

/** Owner / Admin pilot the whole organization (every branch, no assignment needed). */
export function isOrgWideRole(role: string): boolean {
  return parseRoleList(role).some((r) => r === "owner" || r === "admin");
}

/** French labels shown to the Owner and the staff. */
export const ROLE_LABELS: Record<Role, string> = {
  owner: "Propriétaire",
  admin: "Administrateur",
  manager: "Gérant",
  cashier: "Caissier",
  seller: "Vendeur",
  stock_manager: "Gestionnaire de stock",
  accountant: "Comptable",
};

