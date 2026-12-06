# syntax=docker/dockerfile:1
# Immagine di PandaCount: un solo processo che serve API e frontend su 8080.
# Immagini base fissate per digest (aggiornate da Dependabot).

ARG SDK_IMAGE=mcr.microsoft.com/dotnet/sdk:10.0-noble@sha256:cf3f65c82e25016f002204a1940137934f5a368b4fa7084b6b744b08a4832eff
# "chiseled-extra": senza shell né package manager, utente non root, con tzdata e ICU (serve per TZ=Europe/Rome).
ARG RUNTIME_IMAGE=mcr.microsoft.com/dotnet/aspnet:10.0-noble-chiseled-extra@sha256:34effe1dcde0312696c4d45bcb8782f8b3f8dbc7b05510e4c80b3d7ba23252b6

# --- Frontend Angular (da attivare quando esiste web/) --------------------------------------
# FROM node:24-alpine@sha256:<digest> AS web
# WORKDIR /web
# COPY web/package.json web/package-lock.json ./
# RUN npm ci --ignore-scripts
# COPY web/ ./
# RUN npm run build -- --configuration production

# --- Backend -------------------------------------------------------------------------------
FROM ${SDK_IMAGE} AS build
WORKDIR /src
ENV DOTNET_CLI_TELEMETRY_OPTOUT=1 DOTNET_NOLOGO=1

# Restore separato e in locked mode (packages.lock.json): build riproducibile e cache dei layer.
COPY Directory.Build.props ./
COPY src/PandaCount.Shared/PandaCount.Shared.csproj src/PandaCount.Shared/packages.lock.json src/PandaCount.Shared/
COPY src/PandaCount.Api/PandaCount.Api.csproj src/PandaCount.Api/packages.lock.json src/PandaCount.Api/
RUN dotnet restore src/PandaCount.Api/PandaCount.Api.csproj --locked-mode

COPY src/ src/
# Quando c'è il frontend, la sua build sostituisce il segnaposto in wwwroot:
# RUN rm -rf src/PandaCount.Api/wwwroot/*
# COPY --from=web /web/dist/pandacount/browser/ src/PandaCount.Api/wwwroot/
RUN dotnet publish src/PandaCount.Api/PandaCount.Api.csproj -c Release --no-restore -o /app /p:UseAppHost=false

# --- Runtime -------------------------------------------------------------------------------
FROM ${RUNTIME_IMAGE} AS runtime
WORKDIR /app
COPY --from=build /app ./

# Nessuna scrittura su disco: niente socket di diagnostica in /tmp; l'import multipart resta in memoria.
ENV ASPNETCORE_HTTP_PORTS=8080 \
    DOTNET_EnableDiagnostics=0 \
    DOTNET_CLI_TELEMETRY_OPTOUT=1

EXPOSE 8080
# Utente non root "app" (UID 1654) delle immagini chiseled.
USER 1654
ENTRYPOINT ["dotnet", "PandaCount.Api.dll"]
