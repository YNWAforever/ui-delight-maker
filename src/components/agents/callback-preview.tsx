import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { ArrowLeft, ArrowRight, ArrowUpRight, LoaderCircle, Phone, RefreshCw } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
  DialogTrigger,
  DialogClose,
} from "@/components/ui/dialog";
import type { CallbackChoice, CallbackInput } from "@/lib/callback-preview";
import { callbackPreview } from "@/server-functions/native-ops";

type Props = { actorId: string; briefingReference?: string; clientReference?: string };
function RequestLabel({ request }: { request: CallbackChoice }) {
  return (
    <span className="grid min-w-0 gap-1 text-left text-sm [overflow-wrap:anywhere]">
      <span className="font-mono text-xs font-semibold text-primary">{request.code}</span>
      <span className="font-medium">{request.campaign}</span>
      <span className="text-xs text-muted-foreground">
        {request.session} · {request.session_date}
      </span>
    </span>
  );
}
function PreviewBody({ actorId, briefingReference, clientReference }: Props) {
  const scope = briefingReference
    ? { briefing_reference: briefingReference }
    : clientReference
      ? { client_reference: clientReference }
      : {};
  const [input, setInput] = useState<CallbackInput>(scope);
  const [due, setDue] = useState("");
  const result = useQuery({
    queryKey: ["consultation-preview", actorId, scope, input],
    queryFn: () => callbackPreview({ data: { ...input, page: input.page ?? 1 } }),
    retry: false,
    staleTime: 0,
    gcTime: 0,
    refetchOnMount: "always",
  });
  const data = result.data;
  function reset() {
    setDue("");
    if (input.reference || input.page) setInput(scope);
    else void result.refetch();
  }
  if (result.isFetching)
    return (
      <p role="status" className="flex items-center gap-2 py-6 text-sm text-muted-foreground">
        <LoaderCircle aria-hidden className="size-4 animate-spin" />
        Checking your requests…
      </p>
    );
  if (result.isError || !data || data.status === "unavailable")
    return (
      <>
        <p role="alert" className="py-3 text-sm">
          {!result.isError && data?.status === "unavailable"
            ? data.next_action
            : "Could not verify this request. Check your access and date."}
        </p>
        <Button variant="outline" size="sm" onClick={reset}>
          <RefreshCw className="size-4" aria-hidden />
          Refresh requests
        </Button>
      </>
    );
  if (data.status === "choose")
    return (
      <>
        <p className="text-sm font-medium">Select one consultation request</p>
        <ul className="divide-y overflow-hidden rounded-xl border">
          {data.choices.map((request) => (
            <li key={request.reference}>
              <button
                type="button"
                className="flex w-full items-center justify-between gap-3 px-4 py-3 hover:bg-muted focus-visible:bg-muted"
                onClick={() => setInput({ reference: request.reference })}
              >
                <RequestLabel request={request} />
                <ArrowRight className="size-4 shrink-0 text-muted-foreground" aria-hidden />
              </button>
            </li>
          ))}
        </ul>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <Button size="sm" variant="ghost" onClick={() => void result.refetch()}>
            <RefreshCw aria-hidden className="size-4" />
            Refresh
          </Button>
          <div className="flex gap-2">
            {data.page > 1 && (
              <Button
                size="sm"
                variant="outline"
                onClick={() => setInput({ ...scope, page: data.page - 1 })}
              >
                Previous
              </Button>
            )}
            {data.more && (
              <Button
                size="sm"
                variant="outline"
                onClick={() => setInput({ ...scope, page: data.page + 1 })}
              >
                Next
              </Button>
            )}
          </div>
        </div>
      </>
    );
  return (
    <>
      <div className="rounded-xl border bg-muted/30 p-4">
        <RequestLabel request={data.request} />
        <dl className="mt-3 grid grid-cols-[auto_1fr] gap-x-5 gap-y-1 border-t pt-3 text-sm">
          <dt className="text-muted-foreground">Owner</dt>
          <dd>You</dd>
          {data.status === "preview" && (
            <>
              <dt className="text-muted-foreground">Task</dt>
              <dd className="break-words">{data.title}</dd>
              <dt className="text-muted-foreground">Priority</dt>
              <dd className="capitalize">{data.priority}</dd>
              <dt className="text-muted-foreground">Due date</dt>
              <dd className="font-medium">{data.due_date}</dd>
            </>
          )}
        </dl>
      </div>
      {data.status === "needs_date" ? (
        <form
          className="space-y-3"
          onSubmit={(e) => {
            e.preventDefault();
            if (due && due >= data.local_date)
              setInput({ reference: data.request.reference, due_date: due });
          }}
        >
          <label className="block space-y-2 text-sm font-medium">
            Due date
            <Input
              type="date"
              min={data.local_date}
              required
              value={due}
              onChange={(e) => setDue(e.target.value)}
            />
          </label>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-xs text-muted-foreground">{data.timezone}</span>
            <Button size="sm" type="submit" disabled={!due || due < data.local_date}>
              Preview
              <ArrowRight className="size-4" aria-hidden />
            </Button>
          </div>
        </form>
      ) : (
        <>
          <p className="text-sm leading-relaxed">
            In Campaigns, open this webinar and session. Expand Consultation requests, match the
            code and verify the person. Select only that row and enter the date for manual review.
            Stop if anything differs.
          </p>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <Button
              size="sm"
              variant="outline"
              onClick={() => setInput({ reference: data.request.reference })}
            >
              Edit date
            </Button>
            <Button size="sm" asChild>
              <a href="/campaigns">
                Open campaigns
                <ArrowUpRight aria-hidden className="size-4" />
              </a>
            </Button>
          </div>
        </>
      )}
      <Button size="sm" className="justify-self-start" variant="ghost" onClick={reset}>
        <ArrowLeft aria-hidden className="size-4" />
        Choose another request
      </Button>
    </>
  );
}
export function CallbackPreview(props: Props) {
  const inline = !!props.briefingReference;
  return (
    <Dialog>
      <DialogTrigger asChild>
        <Button
          size="sm"
          variant={inline ? "ghost" : "outline"}
          className={inline ? "h-7 px-2 text-xs text-primary" : undefined}
        >
          <Phone className="size-4" aria-hidden />
          Prepare callback
        </Button>
      </DialogTrigger>
      <DialogContent className="max-h-[90dvh] w-[calc(100%-1.5rem)] max-w-lg gap-3 overflow-y-auto rounded-xl">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <Phone aria-hidden className="size-5 text-primary" />
            Prepare callback
          </DialogTitle>
          <DialogDescription>
            Preview only. No task was created or call scheduled.
          </DialogDescription>
        </DialogHeader>
        <PreviewBody
          key={JSON.stringify([props.actorId, props.clientReference, props.briefingReference])}
          {...props}
        />
        <div className="flex justify-end border-t pt-3">
          <DialogClose asChild>
            <Button variant="outline" size="sm">
              Cancel
            </Button>
          </DialogClose>
        </div>
      </DialogContent>
    </Dialog>
  );
}
