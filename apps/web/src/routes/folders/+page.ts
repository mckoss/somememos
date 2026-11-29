// The Folders page became Browse (PLAN.md section 6, "Browse"). Old links
// keep working: `/folders?folder=memos/garden` opens that folder's rename
// dialog there, as it did here.
import { redirect } from '@sveltejs/kit';
import { resolve } from '$app/paths';
import type { PageLoad } from './$types';

export const load: PageLoad = ({ url }) => {
  const folder = url.searchParams.get('folder');
  const query = folder === null ? '' : `?folder=${encodeURIComponent(folder)}&do=rename`;
  redirect(307, `${resolve('/browse')}${query}`);
};
