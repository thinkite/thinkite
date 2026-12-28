import { QueryClient } from "@tanstack/react-query";

/**
 * One QueryClient for the app's lifetime, in its own module so that code
 * outside of React can share it. Chats are not in it: they are in the chat
 * store (client.ts), which follows the server's events.
 */
export const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      staleTime: 30_000,
      retry: 1,
      refetchOnWindowFocus: false,
    },
  },
});
