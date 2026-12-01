{{- define "board.url" -}}
https://{{ required "host is required" .Values.host }}/api/board
{{- end -}}

{{- define "board.spaces" -}}
{{- $pairs := list -}}
{{- range $space, $channel := . -}}
{{- $pairs = append $pairs (printf "%s=%s" $space $channel) -}}
{{- end -}}
{{- join "," $pairs -}}
{{- end -}}


{{- define "board.image" -}}
{{- $image := printf "%v:%v" .Values.image.repository .Values.image.tag -}}
{{- $published := and (eq (toString .Values.image.publishedImage) $image) .Values.image.publishedDigest -}}
{{- $image }}{{ with .Values.image.digest | default $published }}@{{ . }}{{ end -}}
{{- end -}}

{{- define "board.gitlabDirectorySecret" -}}
{{- $name := printf "%s-gitlab-directory" .Release.Name -}}
{{- if gt (len $name) 52 -}}
{{- printf "%s-%s-gitlab-directory" (trunc 25 .Release.Name | trimSuffix "-") (sha256sum .Release.Name | trunc 8) -}}
{{- else -}}
{{- $name -}}
{{- end -}}
{{- end -}}
