namespace PandaCount.Api.Infrastructure;

/// <summary>File statici del frontend che il browser deve rivalidare a ogni richiesta (<c>Cache-Control: no-cache</c>).</summary>
public static class StaticFileCaching
{
    /// <summary>
    /// <c>index.html</c> e i file del service worker di Angular: lo script (<c>ngsw-worker.js</c>), l'elenco dei
    /// file della versione (<c>ngsw.json</c>) e il worker che disinstalla il service worker
    /// (<c>safety-worker.js</c>). Hanno un nome fisso, senza hash: con una copia vecchia in cache HTTP
    /// l'app installata resterebbe ferma alla versione precedente. Gli altri file hanno l'hash nel nome.
    /// </summary>
    public static bool MustRevalidate(string fileName) =>
        fileName is "index.html" or "ngsw-worker.js" or "ngsw.json" or "safety-worker.js";
}
