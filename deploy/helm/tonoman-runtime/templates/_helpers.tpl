{{- define "tr.name" -}}{{ .Release.Name }}{{- end -}}
{{- define "tr.api" -}}{{ include "tr.name" . }}-api{{- end -}}
{{- define "tr.worker" -}}{{ include "tr.name" . }}-worker{{- end -}}
{{- define "tr.labels" -}}
app.kubernetes.io/name: tonoman-runtime
app.kubernetes.io/instance: {{ .Release.Name }}
app.kubernetes.io/version: {{ .Values.image.tag | trunc 63 | trimSuffix "-" | quote }}
{{- end -}}
{{- /* The image of a role: call with (list $root "api") or (list $root "worker"). One build is pushed under both names, so the tag and the digest are the same. */ -}}
{{- define "tr.image" -}}
{{- $root := index . 0 -}}{{- $role := index . 1 -}}
{{- $repo := ternary $root.Values.image.apiRepository $root.Values.image.workerRepository (eq $role "api") -}}
{{- $ref := required "image.tag is required" $root.Values.image.tag | printf "%s:%s" $repo -}}
{{- if $root.Values.image.digest }}{{ printf "%s@%s" $ref $root.Values.image.digest }}{{ else }}{{ $ref }}{{ end -}}
{{- end -}}
{{- define "tr.dbSecret" -}}
{{- if .Values.externalSecrets.database.enabled -}}{{ include "tr.name" . }}-database{{- else -}}{{ required "database.existingSecret is required" .Values.database.existingSecret }}{{- end -}}
{{- end -}}
{{- define "tr.poolSecret" -}}
{{- $root := index . 0 -}}{{- $pool := index . 1 -}}
{{- if $root.Values.externalSecrets.poolToken.enabled -}}{{ include "tr.name" $root }}-pool-{{ $pool.name }}{{- else -}}{{ required "pools[].appTokenSecret is required" $pool.appTokenSecret }}{{- end -}}
{{- end -}}
{{- /* An env var name for a pool's token: TONOMAN_POOL_<NAME>_APP_TOKEN */ -}}
{{- define "tr.poolEnv" -}}TONOMAN_POOL_{{ . | upper | replace "-" "_" }}{{- end -}}

{{- define "tr.internalSecret" -}}
{{- if .Values.internal.existingSecret -}}{{ .Values.internal.existingSecret }}{{- else -}}{{ include "tr.name" . }}-internal{{- end -}}
{{- end -}}

{{- define "tr.caConfigMap" -}}
{{- if .Values.database.caBundle.configMap -}}{{ .Values.database.caBundle.configMap }}{{- else if .Values.database.caBundle.pem -}}{{ include "tr.name" . }}-db-ca{{- end -}}
{{- end -}}

{{- define "tr.anthropicSecret" -}}
{{- if .Values.externalSecrets.anthropic.enabled -}}{{ include "tr.name" . }}-anthropic{{- else -}}{{ required "inference.anthropic.apiKeySecret is required" .Values.inference.anthropic.apiKeySecret }}{{- end -}}
{{- end -}}
{{- /* The Secret of a pool's enrolment token, or "" when the pool has none: call with (list $root $pool). */ -}}
{{- define "tr.enrolSecret" -}}
{{- $root := index . 0 -}}{{- $pool := index . 1 -}}
{{- if $root.Values.cloud.url -}}
{{- if $pool.cloudEnrolSecret -}}{{ $pool.cloudEnrolSecret }}{{- else if $root.Values.externalSecrets.cloudEnrol.enabled -}}{{ include "tr.name" $root }}-enrol-{{ $pool.name }}{{- end -}}
{{- end -}}
{{- end -}}
