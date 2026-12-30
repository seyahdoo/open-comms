import AVFoundation

/// Plays nothing, but does it itself. The sound of a call comes from the processes of WebKit, and the
/// system may not count that as a reason to keep the app going in the background.
final class Silence {
    private let engine = AVAudioEngine()
    private let player = AVAudioPlayerNode()

    func start() {
        guard !engine.isRunning else { return }
        do {
            // Leaves the sound of the call, and that of other apps, as it is.
            try AVAudioSession.sharedInstance().setCategory(.playback, options: .mixWithOthers)
            try AVAudioSession.sharedInstance().setActive(true)
            let format = AVAudioFormat(standardFormatWithSampleRate: 8000, channels: 1)!
            let buffer = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: 8000)!
            buffer.frameLength = 8000 // New buffers are silent.
            if player.engine == nil { engine.attach(player) }
            engine.connect(player, to: engine.mainMixerNode, format: format)
            try engine.start()
            player.scheduleBuffer(buffer, at: nil, options: .loops)
            player.play()
        } catch {
            NSLog("OpenComms: the call may stop in the background: %@", error.localizedDescription)
        }
    }

    func stop() {
        guard engine.isRunning else { return }
        player.stop()
        engine.stop()
        try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
    }
}
