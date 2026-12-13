import Icon from "./Icon";
import VoiceParticles from "../hud/VoiceParticles";
import teroxLogo from "../assets/terox-logo.webp";
import "./onboarding.css";

// Provider credentials are optional and managed in one place, Settings.
export default function MobileOnboarding({ onExplore }) {
  return (
    <div className="ob" role="dialog" aria-modal="true" aria-labelledby="ob-title">
      <div className="ob-inner">
        <div className="ob-art" aria-hidden="true">
          <VoiceParticles status="idle" />
          <img src={teroxLogo} alt="" />
        </div>
        <h1 id="ob-title">
          Meet TEROX<span>.</span>
        </h1>
        <p>Open apps, set timers and control your phone with your voice or keyboard.</p>
        <div className="ob-foot">
          <button type="button" onClick={onExplore}>
            Start on this device <Icon name="arrowRight" size={21} />
          </button>
          <small>
            <Icon name="lock" size={14} /> No account or AI key needed
          </small>
        </div>
      </div>
    </div>
  );
}
