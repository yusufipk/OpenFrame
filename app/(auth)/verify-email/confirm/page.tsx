'use client';

import { Suspense, useState, type FormEvent } from 'react';
import Link from 'next/link';
import { useRouter, useSearchParams } from 'next/navigation';
import { signIn } from 'next-auth/react';
import { Loader2, MailCheck, Video } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { clearLocalReviews } from '@/lib/client/local-review';
import { getSafeCallbackUrl, isSafeRelativePath } from '@/lib/safe-redirect';

function ConfirmEmailContent() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const token = searchParams.get('token') ?? '';
  const callbackUrl = getSafeCallbackUrl(searchParams.get('next'));
  const loginHref =
    callbackUrl === '/dashboard'
      ? '/login?verified=true'
      : `/login?verified=true&callbackUrl=${encodeURIComponent(callbackUrl)}`;
  const [password, setPassword] = useState('');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');

  const handleSubmit = async (event: FormEvent) => {
    event.preventDefault();
    if (loading) return;
    setLoading(true);
    setError('');

    try {
      const response = await fetch('/api/auth/verify-email', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token, password }),
      });
      const body = await response.json().catch(() => null);
      if (!response.ok) {
        setError(body?.error || 'Something went wrong. Please try again.');
        setLoading(false);
        return;
      }

      // The password was just checked, so the visitor is signed in with it
      // instead of being asked for it a second time on the login page.
      const email = typeof body?.data?.email === 'string' ? body.data.email : '';
      const result = email
        ? await signIn('credentials', { email, password, redirect: false, callbackUrl })
        : null;
      if (!result || result.error) {
        router.push(loginHref);
        return;
      }
      clearLocalReviews();
      const destination = getSafeCallbackUrl(result.url || callbackUrl);
      router.push(isSafeRelativePath(destination) ? destination : '/dashboard');
      router.refresh();
    } catch {
      setError('Something went wrong. Please try again.');
      setLoading(false);
    }
  };

  return (
    <div className="min-h-dvh flex items-center justify-center p-4 bg-background">
      <div className="w-full max-w-md">
        <Link href="/" className="flex items-center justify-center gap-2 mb-8">
          <Video className="h-8 w-8 text-primary" />
          <span className="font-bold text-2xl">OpenFrame</span>
        </Link>

        <Card>
          <CardHeader className="text-center">
            <CardTitle className="flex items-center justify-center gap-2">
              <MailCheck className="h-5 w-5" />
              Activate your account
            </CardTitle>
            <CardDescription>Enter the password you signed up with.</CardDescription>
          </CardHeader>
          <CardContent>
            <form onSubmit={handleSubmit} className="space-y-4">
              <div className="space-y-2">
                <Label htmlFor="password">Password</Label>
                <Input
                  id="password"
                  type="password"
                  autoComplete="current-password"
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  maxLength={128}
                  required
                  autoFocus
                  disabled={loading}
                />
              </div>

              {error && (
                <div
                  role="alert"
                  className="p-3 rounded-md bg-destructive/10 text-destructive text-sm"
                >
                  {error}
                </div>
              )}

              <Button type="submit" className="w-full" disabled={loading || !password || !token}>
                {loading && <Loader2 className="h-4 w-4 mr-2 animate-spin" />}
                Activate account
              </Button>

              <p className="text-center text-sm text-muted-foreground">
                Forgot it?{' '}
                <Link href="/register" className="text-primary hover:underline">
                  Sign up again
                </Link>
              </p>
            </form>
          </CardContent>
        </Card>
      </div>
    </div>
  );
}

export default function ConfirmEmailPage() {
  return (
    <Suspense>
      <ConfirmEmailContent />
    </Suspense>
  );
}
