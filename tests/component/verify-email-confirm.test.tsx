// The page behind the verification link. The link alone does not activate an
// account: the visitor gives the password it was signed up with, and is then
// signed in with it instead of being asked again on the login page.
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import ConfirmEmailPage from '@/app/(auth)/verify-email/confirm/page';

const nav = vi.hoisted(() => ({ push: vi.fn(), refresh: vi.fn(), query: '' }));
const signIn = vi.hoisted(() => vi.fn());
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: nav.push, refresh: nav.refresh }),
  useSearchParams: () => new URLSearchParams(nav.query),
}));
vi.mock('next-auth/react', () => ({ signIn }));

const TOKEN = 'a'.repeat(64);
const PASSWORD = 'the password from sign-up';

let request: ReturnType<typeof vi.fn>;

function answer(status: number, body: unknown) {
  request = vi.fn(async () => new Response(JSON.stringify(body), { status }));
  vi.stubGlobal('fetch', request);
}

function submit(password = PASSWORD) {
  fireEvent.change(screen.getByLabelText('Password'), { target: { value: password } });
  fireEvent.click(screen.getByRole('button', { name: 'Activate account' }));
}

beforeEach(() => {
  nav.query = `token=${TOKEN}`;
  signIn.mockResolvedValue({ error: null, url: null });
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

describe('the verification link page', () => {
  it('sends the token with the password, then signs the visitor in and moves on', async () => {
    answer(200, { data: { verified: true, email: 'new@example.com' } });
    render(<ConfirmEmailPage />);

    submit();

    await waitFor(() => expect(nav.push).toHaveBeenCalledWith('/dashboard'));
    const [url, init] = request.mock.calls[0];
    expect(url).toBe('/api/auth/verify-email');
    expect(init.method).toBe('POST');
    expect(JSON.parse(init.body)).toEqual({ token: TOKEN, password: PASSWORD });
    expect(signIn).toHaveBeenCalledWith('credentials', {
      email: 'new@example.com',
      password: PASSWORD,
      redirect: false,
      callbackUrl: '/dashboard',
    });
  });

  it('shows a refused password and lets the visitor try again', async () => {
    answer(403, { error: 'Incorrect password.' });
    render(<ConfirmEmailPage />);

    submit('not the password');

    expect(await screen.findByText('Incorrect password.')).toBeVisible();
    expect(screen.getByRole('button', { name: 'Activate account' })).toBeEnabled();
    expect(screen.getByLabelText('Password')).toBeEnabled();
    expect(signIn).not.toHaveBeenCalled();
    expect(nav.push).not.toHaveBeenCalled();
  });

  it('goes to the place the visitor was heading for', async () => {
    nav.query = `token=${TOKEN}&next=${encodeURIComponent('/invitations/accept?token=abc')}`;
    answer(200, { data: { verified: true, email: 'new@example.com' } });
    render(<ConfirmEmailPage />);

    submit();

    await waitFor(() => expect(nav.push).toHaveBeenCalledWith('/invitations/accept?token=abc'));
  });

  it('ignores a destination on another site', async () => {
    nav.query = `token=${TOKEN}&next=${encodeURIComponent('https://elsewhere.example/landing')}`;
    answer(200, { data: { verified: true, email: 'new@example.com' } });
    render(<ConfirmEmailPage />);

    submit();

    await waitFor(() => expect(nav.push).toHaveBeenCalledWith('/dashboard'));
  });

  it('falls back to the login page when the sign-in after activation does not go through', async () => {
    answer(200, { data: { verified: true, email: 'new@example.com' } });
    signIn.mockResolvedValue({ error: 'CredentialsSignin', url: null });
    render(<ConfirmEmailPage />);

    submit();

    await waitFor(() => expect(nav.push).toHaveBeenCalledWith('/login?verified=true'));
  });

  it('cannot be submitted without a token or without a password', () => {
    answer(200, {});
    nav.query = '';
    const { unmount } = render(<ConfirmEmailPage />);
    fireEvent.change(screen.getByLabelText('Password'), { target: { value: PASSWORD } });
    expect(screen.getByRole('button', { name: 'Activate account' })).toBeDisabled();
    unmount();

    nav.query = `token=${TOKEN}`;
    render(<ConfirmEmailPage />);
    expect(screen.getByRole('button', { name: 'Activate account' })).toBeDisabled();
    expect(request).not.toHaveBeenCalled();
  });
});
