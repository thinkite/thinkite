import { useMutation, useQuery } from "@tanstack/react-query";
import { queryClient } from "@/lib/query";

const ask = (path: string, init?: RequestInit) =>
  fetch(path, init).then((res) => res.json() as Promise<boolean>);

/** A switch that the app's own process acts on (server/setting.ts). Its state
 *  is undefined while loading. */
export function useAppSetting(path: string) {
  const queryKey = ["app-setting", path];
  const { data } = useQuery({ queryKey, queryFn: () => ask(path) });
  const { mutate, variables } = useMutation({
    mutationFn: (on: boolean) => ask(`${path}?on=${on}`, { method: "POST" }),
    onSuccess: (on) => queryClient.setQueryData(queryKey, on),
  });
  return [variables ?? data, mutate] as const;
}
