{
  description = "t3-mammoth-router: durable ACP model router for T3 Code using Mammoth-1, models.dev, and Artificial Analysis";

  inputs.nixpkgs.url = "github:NixOS/nixpkgs/nixos-unstable";

  outputs = { self, nixpkgs }:
    let
      systems = [ "aarch64-darwin" "x86_64-darwin" "x86_64-linux" "aarch64-linux" ];
      bunSources = {
        aarch64-darwin = {
          url = "https://github.com/oven-sh/bun/releases/download/bun-v1.4.5/bun-darwin-aarch64.zip";
          sha256 = "b5d6bc2e13caf14e57c89661e89efd073ff16165b41bfe43882616410609cd10";
        };
        x86_64-darwin = {
          url = "https://github.com/oven-sh/bun/releases/download/bun-v1.4.5/bun-darwin-x64.zip";
          sha256 = "a4972e778cce4b6a194d7d289f326aa61576d71d80b7a53e9da2f3739566e5fd";
        };
        aarch64-linux = {
          url = "https://github.com/oven-sh/bun/releases/download/bun-v1.4.5/bun-linux-aarch64.zip";
          sha256 = "18656a3bf0ea5641f5796ae4213b75255579a70a0fded2f337933785568cdf84";
        };
        x86_64-linux = {
          url = "https://github.com/oven-sh/bun/releases/download/bun-v1.4.5/bun-linux-x64.zip";
          sha256 = "94559b3b528995a49452f9f2404cec74f2efd7d06e0a000a8cd214b02c3666eb";
        };
      };
      forAll = f: nixpkgs.lib.genAttrs systems (system:
        let
          pkgs = nixpkgs.legacyPackages.${system};
          srcInfo = bunSources.${system};
          bun145 = pkgs.stdenvNoCC.mkDerivation {
            pname = "bun";
            version = "1.4.5";
            src = pkgs.fetchurl {
              inherit (srcInfo) url sha256;
            };
            nativeBuildInputs = [ pkgs.unzip ] ++ pkgs.lib.optionals pkgs.stdenv.hostPlatform.isLinux [ pkgs.autoPatchelfHook ];
            buildInputs = pkgs.lib.optionals pkgs.stdenv.hostPlatform.isLinux [ pkgs.stdenv.cc.cc.lib ];
            dontConfigure = true;
            dontBuild = true;
            installPhase = ''
              mkdir -p $out/bin
              cp bun $out/bin/bun
              chmod +x $out/bin/bun
              ln -s $out/bin/bun $out/bin/bunx
            '';
          };
        in
        f { inherit pkgs bun145; }
      );
    in {
      devShells = forAll ({ pkgs, bun145 }: {
        default = pkgs.mkShell {
          packages = [
            bun145
            pkgs.git
          ];
        };
      });
    };
}
