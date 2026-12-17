#!/bin/sh
# Only the protocol fields that the test checks go into the request log.
set -eu
record=$HOME/requests
history=$HOME/turns.json
thread=thread-${HOME##*/}
: >> "$record"
[ "$1" = app-server ] && [ "$2" = --stdio ] || exit 1
shift 2
case "$*" in *dummy-key-*) exit 1 ;; esac
jq -cn --args '{method:"app-server",args:$ARGS.positional}' -- "$@" >> "$record"

while IFS= read -r line; do
    method=$(printf '%s\n' "$line" | jq -er '.method')
    id=$(printf '%s\n' "$line" | jq -r '.id // empty')
    case "$method" in
        initialize|initialized)
            printf '{"method":"%s"}\n' "$method" >> "$record"
            if [ "$method" = initialize ]; then
                printf '{"id":%s,"result":{}}\n' "$id"
            fi
            ;;
        account/login/start)
            printf '%s\n' "$line" | jq -ce 'select(.params.type == "apiKey" and (.params.apiKey | length > 0)) | {method}' >> "$record"
            printf '{"id":%s,"result":{}}\n' "$id"
            ;;
        thread/start|thread/resume)
            printf '%s\n' "$line" | jq -c --arg issued "$thread" \
                '{method,$issued,threadId:.params.threadId,model:.params.model,exclude:.params.config.shell_environment_policy.exclude}' >> "$record"
            if [ "$method" = thread/start ]; then
                printf '[]\n' > "$history"
                turn="turn-1"
            else
                turn="turn-2"
            fi
            printf '%s\n' "$line" | jq -ce --arg thread "$thread" --slurpfile turns "$history" \
                'select(.params.model | type == "string") | {id,result:{model:.params.model,thread:{id:$thread,turns:$turns[0]}}}'
            ;;
        turn/start)
            printf '%s\n' "$line" | jq -c --arg turnId "$turn" \
                '{method,$turnId,threadId:.params.threadId,prompt:.params.clientUserMessageId,input:.params.input}' >> "$record"
            printf '%s\n' "$line" | jq -c --arg id "$turn" \
                '[{$id,status:"completed",items:[{type:"userMessage",clientId:.params.clientUserMessageId,content:.params.input}]}]' > "$history"
            printf '{"id":%s,"result":{"turn":{"id":"%s","status":"inProgress"}}}\n' "$id" "$turn"
            printf '{"method":"turn/completed","params":{"threadId":"%s","turn":{"id":"%s","status":"completed"}}}\n' "$thread" "$turn"
            ;;
        *) exit 1 ;;
    esac
done
