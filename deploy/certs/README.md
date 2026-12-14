# Database CA certificates

Put the CA certificate of a hosted database here, for example Supabase's (Project Settings → Database → SSL
configuration → Download certificate), saved as `supabase-ca.crt`. The API and migrations see this folder as `/certs`,
so `DATABASE_URL` ends with `?sslmode=verify-full&sslrootcert=/certs/supabase-ca.crt`.

A CA certificate is public, so it is safe to keep in the repository.
