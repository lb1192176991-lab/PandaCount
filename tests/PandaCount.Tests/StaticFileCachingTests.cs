using PandaCount.Api.Infrastructure;

namespace PandaCount.Tests;

public class StaticFileCachingTests
{
    [Theory]
    [InlineData("index.html", true)]
    [InlineData("ngsw-worker.js", true)]
    [InlineData("ngsw.json", true)]
    [InlineData("safety-worker.js", true)]
    [InlineData("main-MSQPCMFZ.js", false)]
    [InlineData("styles-NXCF2WDC.css", false)]
    [InlineData("manifest.webmanifest", false)]
    public void Service_worker_files_and_index_are_always_revalidated(string fileName, bool expected) =>
        Assert.Equal(expected, StaticFileCaching.MustRevalidate(fileName));
}
