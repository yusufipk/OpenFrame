import { hasCollaboratorBillingBackedAccess, requireAuthOrRedirect } from '@/lib/route-access';
import { getBillingOverview } from '@/lib/billing';
import { db } from '@/lib/db';
import SettingsPageClient from './settings-page-client';

export default async function SettingsPage() {
  const session = await requireAuthOrRedirect();
  if (!session?.user?.id) {
    return null;
  }

  const [billing, hasCollaboratorAccess, passwordAccounts] = await Promise.all([
    getBillingOverview(session.user.id),
    hasCollaboratorBillingBackedAccess(session.user.id),
    db.user.count({ where: { id: session.user.id, password: { not: null } } }),
  ]);

  return (
    <SettingsPageClient
      hasPassword={passwordAccounts > 0}
      billingOnly={!billing.subscription.hasBillingAccess && !hasCollaboratorAccess}
    />
  );
}
