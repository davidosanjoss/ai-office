# Jogos do PC no Android pelo Arx

**Proposta para validar.** Manter a experiência no Arx, com um processo de streaming separado no PC. Medir Sunshine + Moonlight como referência e comparar com um protótipo WebRTC dentro do Arx. Se a experiência for equivalente, preferir WebRTC pela integração com o pareamento atual. Se houver diferença importante na latência ou na estabilidade, avaliar o cliente Moonlight integrado antes de escolher.

O computador identificado usa Linux, Wayland e uma Radeon Navi 22. A identificação da GPU não confirma que a sessão tem acesso à aceleração de vídeo. Verificar o dispositivo de renderização, o encoder VA-API e as permissões de captura na sessão gráfica real. A lista de jogos, os controles do celular e a qualidade do Wi-Fi entram no teste.

## Comparação

| Produto | Conexão e proteção | Vantagens | Limitações para o Arx |
|---|---|---|---|
| Steam Link / Remote Play | A Valve documenta descoberta UDP 27036, streaming UDP 27031 e 27036, TCP 27036 e 27037. A documentação consultada não detalha as cifras por fluxo. | Referência rápida para jogos Steam, controle e diagnóstico de tempo por etapa. | A perda de foco pode mostrar o desktop. Jogos externos têm suporte limitado. O protocolo de streaming não é uma API de integração documentada nessa referência. |
| Sunshine + Moonlight | Pareamento com chave do cliente, negociação RTSP, fluxos de mídia e controle. O Sunshine permite exigir criptografia em LAN e WAN. | Cliente Android aberto, suporte a AMD e Linux, otimizações para jogos. | Integrar o cliente exige revisar GPL-3.0 e dependências nativas. A captura de tela e os controles precisam de isolamento próprio. |
| Parsec | Conexão entre pares com DTLS 1.2 e AES-128 para áudio, vídeo e entrada. Token de uso único após estabelecer o canal. | Referência de autenticação por sessão e transporte interativo. | O cliente Linux não hospeda jogos. |
| Selkies | WebRTC com SRTP e canais de dados. Também oferece transporte WebSocket. | Referência aberta para Linux, GPU e sessões isoladas. | O modelo de desktop remoto precisa ser limitado à sessão de jogo. Avaliar o custo de rodar jogos e controles em um ambiente isolado. |

Referências primárias

- [Valve Remote Play](https://help.steampowered.com/en/faqs/view/0689-74B8-92AC-10F2)
- [Sunshine](https://docs.lizardbyte.dev/projects/sunshine/master/) e [configuração de captura, rede e criptografia](https://docs.lizardbyte.dev/projects/sunshine/master/md_docs_2configuration.html)
- [Moonlight e pareamento](https://github.com/moonlight-stream/moonlight-docs/wiki/Frequently-Asked-Questions), [Android](https://github.com/moonlight-stream/moonlight-android), [RTSP](https://github.com/moonlight-stream/moonlight-common-c/blob/master/src/RtspConnection.c) e [controle](https://github.com/moonlight-stream/moonlight-common-c/blob/master/src/ControlStream.c)
- [Parsec e segurança](https://support.parsec.app/hc/en-us/articles/32361366289940-Security-At-Parsec) e [Linux](https://support.parsec.app/hc/en-us/articles/32381552552340-Install-Parsec-App-on-Linux)
- [Selkies](https://github.com/selkies-project/selkies/blob/main/crates/selkies/README.md)

## Arquitetura proposta

1. **Arx Android** em android/src/games/ com catálogo, controle, vídeo e áudio. **Agente** em internal/games/ com política e ciclo da sessão. **Processo de streaming** em cmd/arx-games/ com acesso apenas aos recursos necessários. Pastas organizam o código. A separação de processos, a política do sistema e o isolamento gráfico limitam o acesso.
2. **Autorização** pelo canal cifrado existente. Adicionar permissão independente para jogos, com seleção de títulos no computador. O aparelho assina o pedido de início com identidade do computador, jogo, identificador único, prazo e vinculação à negociação de mídia. Validar o pedido no agente e consumir a autorização uma única vez. A biometria ocorre no início da sessão. O gateway não recebe credenciais de jogo.
3. **Mídia direta** entre celular e PC pelo Tailscale. Restringir o acesso ao aparelho autorizado, com política de rede e verificação no agente. A VM continua no caminho da autorização. Em WebRTC, trocar oferta, resposta e impressões digitais DTLS pelo canal autenticado. Limitar candidatos e interfaces ao caminho permitido. Usar DTLS-SRTP para áudio e vídeo e canais de dados protegidos por DTLS para entrada. Evitar servidores públicos de sinalização e retransmissão.
4. **Controle** com estados recentes de eixos e movimento em canal sem retransmissão. Enviar eventos de botão com entrega confiável e reconciliar periodicamente o estado completo. Liberar botões e neutralizar o controle ao perder a conexão. Começar com um controle virtual, sem teclado, mouse, área de transferência ou terminal.
5. **Captura** de uma sessão gráfica dedicada. Avaliar Gamescope e captura por portal Wayland/PipeWire. Verificar se menus, janelas de autenticação e perda de foco podem expor o desktop. Bloquear a transmissão quando a superfície autorizada desaparecer. Executar jogos por identificadores locais, com argumentos fixos. Limitar o acesso ao dispositivo de entrada virtual e à GPU. Encerrar a transmissão por revogação, inatividade ou comando local.

O Arx já dispõe de autenticação de ambas as pontas e chaves efêmeras no canal do AI Office. Reutilizar essa base para a autorização, com escopo próprio. O transporte de mídia deve ter chaves próprias e autenticar a mesma sessão. Um gateway comprometido ainda consegue interromper a conexão.

- [Segurança do Arx](../../arx/docs/seguranca.md)
- [Tailscale e conexões diretas ou retransmitidas](https://tailscale.com/docs/reference/connection-types)
- [WebRTC e segurança](https://www.rfc-editor.org/rfc/rfc8827.html) e [canais de dados](https://www.rfc-editor.org/rfc/rfc8831.html)
- [Android e decodificação de baixa latência](https://developer.android.com/about/versions/11/features)

## Como decidir

- Medir Steam Link e Sunshine/Moonlight no mesmo jogo e aparelho. No Sunshine, exigir criptografia com lan_encryption_mode e wan_encryption_mode em 2. Desativar UPnP, restringir portas à rede privada e manter a administração local. Fazer o pareamento presencialmente. Usar uma sessão de teste sem dados pessoais.
- Comparar com WebRTC no Arx usando 720p a 60 fps, H.264 por hardware, áudio Opus e controle Bluetooth. Testar 1080p e HEVC após confirmar suporte. Medir também os controles de toque.
- Repetir no Wi-Fi e em 5G. Registrar se o caminho foi direto, por Peer Relay ou DERP. Medir latência do botão à imagem com câmera de alta velocidade, mediana e percentil 95, perda de quadros, tempo de codificação e decodificação, bitrate, aquecimento e autonomia em 30 minutos. Separar a latência da rede da latência total.
- Como meta inicial, buscar p95 de até 100 ms no Wi-Fi e no máximo 15 ms acima da referência Sunshine. Ajustar a meta ao gênero do jogo. Em redes ruins, reduzir bitrate e resolução antes de acumular quadros. A conexão por relay merece um aviso de desempenho.
- Antes de liberar o acesso remoto, testar tentativa de reutilizar uma autorização, outro aparelho na mesma rede, revogação durante a partida, perda de foco, queda de conexão com botão pressionado e saída do jogo. Nenhuma dessas situações deve expor o desktop ou deixar o controle ativo.
