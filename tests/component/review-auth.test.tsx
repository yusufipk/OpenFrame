import { fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { LoginForm } from '@/app/(auth)/login/login-form';
import RegisterPageClient from '@/app/(auth)/register/register-page-client';
import { clearLocalReviews, localReviewFile, rememberLocalReview } from '@/lib/client/local-review';

const observed = vi.hoisted(() => vi.fn());
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn() }),
  useSearchParams: () => new URLSearchParams(),
}));
vi.mock('next-auth/react', () => ({
  signIn: (provider: string) => observed(provider, localReviewFile('v', 'prior')),
}));
afterEach(() => {
  clearLocalReviews();
  observed.mockClear();
});
it.each(['login', 'register'])('releases the previous account before OAuth from %s', (flow) => {
  const file = new File(['sample'], 'movie.mov');
  rememberLocalReview('v', 'prior', file);
  if (flow === 'register')
    render(<RegisterPageClient requireInviteCode={false} googleEnabled githubEnabled />);
  else render(<LoginForm googleEnabled githubEnabled />);
  expect(localReviewFile('v', 'prior')).toBe(file);
  fireEvent.click(screen.getByRole('button', { name: 'Continue with Google' }));
  expect(observed).toHaveBeenCalledWith('google', undefined);
});
