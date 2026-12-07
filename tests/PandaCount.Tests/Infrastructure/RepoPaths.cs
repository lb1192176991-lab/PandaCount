namespace PandaCount.Tests.Infrastructure;

/// <summary>Percorsi nel repository (per i file generati e versionati, come quelli in docs/).</summary>
public static class RepoPaths
{
    /// <summary>Cartella del repository: la prima, risalendo dalla cartella dei test, che contiene PandaCount.sln.</summary>
    public static string Root => FindRoot();

    private static string FindRoot()
    {
        var dir = new DirectoryInfo(AppContext.BaseDirectory);
        while (dir is not null && !File.Exists(Path.Combine(dir.FullName, "PandaCount.sln"))) dir = dir.Parent;
        return dir?.FullName ?? throw new InvalidOperationException("PandaCount.sln non trovato.");
    }
}
