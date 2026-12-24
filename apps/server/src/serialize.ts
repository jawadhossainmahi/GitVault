import type { CredentialView, DiscoveredRepo } from '@gitvault/core';

export function credentialDto(c: CredentialView) {
  const { githubUserId: _id, ...rest } = c;
  return rest;
}

export function repositoryDto(r: DiscoveredRepo) {
  return {
    githubId: r.ref.githubId,
    owner: r.ref.owner,
    name: r.ref.name,
    fullName: `${r.ref.owner}/${r.ref.name}`,
    ownerType: r.ownerType,
    visibility: r.visibility,
    defaultBranch: r.defaultBranch,
    archived: r.archived,
    permissions: r.permissions,
    ownership: r.ownership,
  };
}
