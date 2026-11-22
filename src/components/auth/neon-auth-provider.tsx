import { useMemo, type ComponentProps, type ReactNode } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { NeonAuthUIProvider } from "@neondatabase/auth-ui";
import { crmQueryKeys } from "@/lib/query-keys";
import { getAuthClient } from "@/lib/auth/neon-auth";

type NeonAuthProviderProps = Omit<
  ComponentProps<typeof NeonAuthUIProvider>,
  "authClient" | "children"
> & {
  children: ReactNode;
  onEmailVerificationRequired?: (email: string) => void;
};

export function NeonAuthProvider({
  children,
  onEmailVerificationRequired,
  onSessionChange,
  ...props
}: NeonAuthProviderProps) {
  const queryClient = useQueryClient();
  const authClient = useMemo(
    () => getAuthClient(onEmailVerificationRequired),
    [onEmailVerificationRequired],
  );

  return (
    <NeonAuthUIProvider
      authClient={authClient}
      {...props}
      onSessionChange={async () => {
        queryClient.removeQueries({ queryKey: crmQueryKeys.shell(), exact: true });
        await onSessionChange?.();
      }}
    >
      {children}
    </NeonAuthUIProvider>
  );
}
