{{- define "tr.name" -}}{{ .Release.Name }}{{- end -}}
{{- define "tr.api" -}}{{ include "tr.name" . }}-api{{- end -}}
{{- define "tr.worker" -}}{{ include "tr.name" . }}-worker{{- end -}}
{{- define "tr.labels" -}}
app.kubernetes.io/name: tonoman-runtime
app.kubernetes.io/instance: {{ .Release.Name }}
app.kubernetes.io/version: {{ .Values.image.tag | trunc 63 | trimSuffix "-" | quote }}
{{- end -}}
{{- define "tr.image" -}}
{{- $ref := required "image.tag is required" .Values.image.tag | printf "%s:%s" .Values.image.repository -}}
{{- if .Values.image.digest }}{{ printf "%s@%s" $ref .Values.image.digest }}{{ else }}{{ $ref }}{{ end -}}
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
