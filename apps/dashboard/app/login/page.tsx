'use client';

import { useState, type SubmitEvent } from 'react';
import { api } from '../../lib/api';

export default function Login() {
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  async function submit(event: SubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    setBusy(true);
    setError('');
    const form = new FormData(event.currentTarget);
    try {
      await api('/auth/login', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ email: form.get('email'), password: form.get('password') }),
      });
      window.location.assign('/');
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Đăng nhập thất bại');
      setBusy(false);
    }
  }

  return (
    <main className="flex min-h-screen items-center justify-center p-4">
      <form onSubmit={(e) => void submit(e)} className="card w-full max-w-sm space-y-3">
        <h1 className="text-lg font-semibold">Yelio Video Factory</h1>
        <input className="field" name="email" type="email" placeholder="Email" required />
        <input
          className="field"
          name="password"
          type="password"
          placeholder="Mật khẩu"
          required
        />
        {error && <p className="text-sm text-red-400">{error}</p>}
        <button className="btn w-full" disabled={busy}>
          Đăng nhập
        </button>
      </form>
    </main>
  );
}
